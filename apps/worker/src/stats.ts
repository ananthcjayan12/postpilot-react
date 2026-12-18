import { Hono } from 'hono';
import type { AppEnv, Env } from './env';
import { AppError, now } from './lib';
import { requireSessionOrApiKey } from './auth';
import { instagramGraph, instagramToken } from './oauth';
import { instagramProviderFor, listInstagramChannels, resolveInstagramChannel, type InstagramChannel } from './channels';

/**
 * Instagram stats for every connected account (Instagram API with Instagram Login, permission
 * instagram_business_manage_insights). The cron reads a few numbers at a time so it stays inside the Worker's
 * subrequest budget: the post list twice a day, each post's insights more often while it is new, and the account's
 * followers and daily insights once a day. Metric names follow Meta's IG Media / IG User insights reference.
 */
export const REEL_METRICS = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate'];
/** Fallback when Instagram refuses part of the reel list (some metrics are "in development"), and for photos. */
export const CORE_METRICS = ['views', 'reach', 'likes', 'comments', 'shares', 'saved', 'total_interactions'];
export const ACCOUNT_METRICS = ['views', 'reach', 'accounts_engaged', 'total_interactions', 'follows_and_unfollows'];
const CORE_ACCOUNT_METRICS = ['views', 'reach', 'total_interactions'];
const MEDIA_FIELDS = 'id,media_type,permalink,shortcode,thumbnail_url,timestamp,like_count,comments_count';
const HOUR = 3600000, DAY = 24 * HOUR;
const LIST_EVERY = 12 * HOUR;
const AUTH_RETRY = 6 * HOUR;

/** When to read a post's numbers again: often in its first days, when reels move most, then less and less. */
export function nextFetchAt(postedAt: string | null | undefined, at = Date.now()) {
  const posted = Date.parse(postedAt || '');
  const age = Number.isFinite(posted) ? at - posted : 365 * DAY;
  const wait = age < 2 * DAY ? 6 * HOUR : age < 8 * DAY ? DAY : age < 31 * DAY ? 3 * DAY : age < 92 * DAY ? 7 * DAY : 30 * DAY;
  return at + wait;
}

type GraphFailure = { ok: false; status: number; message: string; auth: boolean; transient: boolean };
type GraphResult = { ok: true; body: any } | GraphFailure;
/** A Graph API read that reports failures instead of throwing, so one post's problem never stops the others. */
async function graph(env: Env, path: string, token: string): Promise<GraphResult> {
  let response: Response;
  try {
    response = await fetch(instagramGraph(env, path), { headers: { Authorization: `Bearer ${token}` } });
  } catch (error) {
    return { ok: false, status: 0, message: error instanceof Error ? error.message : 'Network error', auth: false, transient: true };
  }
  const body: any = await response.json().catch(() => ({}));
  if (response.ok) return { ok: true, body };
  const code = Number(body?.error?.code);
  const message = String(body?.error?.message || `Instagram request failed (${response.status})`).slice(0, 300);
  // One post Instagram will not open (deleted, a collab post owned by someone else) answers code 100, "Unsupported get request.
  // Object with ID … does not exist, cannot be loaded due to missing permissions…". That is about the post, not the account's
  // permission, so it must not stop the account's other posts (on 18 Dec one such post left 11 of @drpoojasatheesh's reels unread).
  const missing = code === 100 && /does not exist|unsupported get request/i.test(message);
  const auth = !missing && (response.status === 401 || response.status === 403 || [10, 190, 200].includes(code) || /permission/i.test(message));
  const transient = response.status === 429 || response.status >= 500 || [1, 2, 4, 17, 32, 613].includes(code);
  return { ok: false, status: response.status, message, auth: auth && !transient, transient };
}

/** Insights response → { metric: value }. A total_value metric keeps its breakdowns when Instagram sends them. */
export function insightValues(body: any) {
  const out: Record<string, unknown> = {};
  for (const item of body?.data || []) {
    if (!item?.name) continue;
    const total = item.total_value;
    out[item.name] = total ? (total.breakdowns ? total : total.value) : item.values?.[0]?.value ?? null;
  }
  return out;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);
const reconnectMessage = (channel: InstagramChannel) =>
  `Reconnect @${channel.username || channel.accountId} in PostPilot (Accounts) so it can read Instagram stats.`;

type Account = { user: string; channel: InstagramChannel };
type SyncOptions = { budget: number; user?: string; accountId?: string; force?: boolean; at?: number };
export type SyncSummary = { calls: number; listed: number; refreshed: number; failed: number; errors: string[] };

/** One sync pass: list posts and read the account's day when due, then refresh the posts that are due. */
export async function syncInstagramStats(env: Env, options: SyncOptions): Promise<SyncSummary> {
  const at = options.at ?? Date.now();
  const summary: SyncSummary = { calls: 0, listed: 0, refreshed: 0, failed: 0, errors: [] };
  const left = () => options.budget - summary.calls;
  const accounts = await syncAccounts(env, options);
  const tokens = new Map<string, string | null>();
  const blocked = new Set<string>();
  const key = (a: { user: string; accountId: string }) => `${a.user}:${a.accountId}`;
  async function tokenFor(user: string, accountId: string) {
    const k = key({ user, accountId });
    if (!tokens.has(k)) {
      const provider = await instagramProviderFor(env, user, accountId);
      tokens.set(k, provider ? await instagramToken(env, user, provider).catch(() => null) : null);
    }
    return tokens.get(k)!;
  }
  async function setState(user: string, accountId: string, patch: { listed_at?: number; day_done?: string; error?: string | null; retry_at?: number }) {
    await env.DB.prepare('INSERT INTO ig_stats_state(user_id,account_id) VALUES(?,?) ON CONFLICT DO NOTHING').bind(user, accountId).run();
    const sets = Object.keys(patch).map((name) => `${name}=?`).join(',');
    await env.DB.prepare(`UPDATE ig_stats_state SET ${sets} WHERE user_id=? AND account_id=?`).bind(...Object.values(patch), user, accountId).run();
  }
  async function authFailed(account: { user: string; accountId: string }, channel: InstagramChannel | undefined, failure: GraphFailure) {
    blocked.add(key(account));
    const message = channel ? reconnectMessage(channel) : 'Reconnect this Instagram account in PostPilot so it can read stats.';
    summary.errors.push(`${message} (${failure.message})`);
    await setState(account.user, account.accountId, { error: `${message} Instagram said: ${failure.message}`, retry_at: at + AUTH_RETRY });
  }

  // 1. Per account: the post list (twice a day) and the account's day (once a day).
  for (const { user, channel } of accounts) {
    const accountId = channel.accountId;
    const state = await env.DB.prepare('SELECT * FROM ig_stats_state WHERE user_id=? AND account_id=?').bind(user, accountId)
      .first<{ listed_at: number; day_done: string | null; retry_at: number }>();
    // After a refused permission it waits, unless the account was connected again since then.
    const reconnected = Date.parse(channel.connectedAt || '') > (state?.retry_at ?? 0) - AUTH_RETRY;
    if (!options.force && state && state.retry_at > at && !reconnected) { blocked.add(key({ user, accountId })); continue; }
    const token = await tokenFor(user, accountId);
    if (!token) { blocked.add(key({ user, accountId })); await setState(user, accountId, { error: reconnectMessage(channel), retry_at: at + AUTH_RETRY }); continue; }
    if (left() <= 0) break;
    if (options.force || !state || at - state.listed_at >= LIST_EVERY) {
      // The first listing goes back further (old posts count too); later ones only need the newest page.
      const pages = state?.listed_at ? 1 : 4;
      let path = `${accountId}/media?${new URLSearchParams({ fields: MEDIA_FIELDS, limit: '50' })}`;
      let failure: GraphFailure | undefined;
      for (let page = 0; page < pages && left() > 0; page++) {
        summary.calls++;
        const result = await graph(env, path, token);
        if (!result.ok) { failure = result; break; }
        const items: any[] = result.body?.data || [];
        if (items.length) await env.DB.batch(items.map((item) => env.DB.prepare(
          `INSERT INTO ig_media(user_id,account_id,media_id,media_type,permalink,shortcode,thumbnail_url,posted_at,like_count,comments_count,next_fetch_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,0)
           ON CONFLICT(user_id,account_id,media_id) DO UPDATE SET media_type=excluded.media_type,permalink=excluded.permalink,shortcode=excluded.shortcode,
             thumbnail_url=excluded.thumbnail_url,posted_at=excluded.posted_at,like_count=excluded.like_count,comments_count=excluded.comments_count`,
        ).bind(user, accountId, String(item.id), item.media_type ?? null, item.permalink ?? null, item.shortcode ?? null, item.thumbnail_url ?? null,
          item.timestamp ? new Date(item.timestamp).toISOString() : null, item.like_count ?? null, item.comments_count ?? null)));
        summary.listed += items.length;
        const after = result.body?.paging?.cursors?.after;
        if (!result.body?.paging?.next || !after) break;
        path = `${accountId}/media?${new URLSearchParams({ fields: MEDIA_FIELDS, limit: '50', after })}`;
      }
      if (failure?.auth) { await authFailed({ user, accountId }, channel, failure); continue; }
      if (failure) summary.errors.push(`@${channel.username || accountId} post list: ${failure.message}`);
      else await setState(user, accountId, { listed_at: at, error: null, retry_at: 0 });
    }
    if (state?.day_done !== day(at) && left() >= 2) {
      // Followers as of today; account insights for the day before yesterday (Instagram can lag up to 48 hours).
      summary.calls++;
      const profile = await graph(env, `${accountId}?${new URLSearchParams({ fields: 'followers_count,media_count' })}`, token);
      if (!profile.ok && profile.auth) { await authFailed({ user, accountId }, channel, profile); continue; }
      if (profile.ok) await env.DB.prepare(
        `INSERT INTO ig_account_days(user_id,account_id,day,followers_count,media_count,fetched_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(user_id,account_id,day) DO UPDATE SET followers_count=excluded.followers_count,media_count=excluded.media_count,fetched_at=excluded.fetched_at`,
      ).bind(user, accountId, day(at), profile.body?.followers_count ?? null, profile.body?.media_count ?? null, now()).run();
      const start = Date.parse(`${day(at - 2 * DAY)}T00:00:00Z`) / 1000;
      const insightsPath = (metrics: string[]) => `${accountId}/insights?${new URLSearchParams({ metric: metrics.join(','), metric_type: 'total_value', period: 'day', since: String(start), until: String(start + 86400) })}`;
      summary.calls++;
      let insights = await graph(env, insightsPath(ACCOUNT_METRICS), token);
      if (!insights.ok && !insights.auth && !insights.transient && left() > 0) { summary.calls++; insights = await graph(env, insightsPath(CORE_ACCOUNT_METRICS), token); }
      if (!insights.ok && insights.auth) { await authFailed({ user, accountId }, channel, insights); continue; }
      await env.DB.prepare(
        `INSERT INTO ig_account_days(user_id,account_id,day,metrics,metrics_error,fetched_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(user_id,account_id,day) DO UPDATE SET metrics=excluded.metrics,metrics_error=excluded.metrics_error,fetched_at=excluded.fetched_at`,
      ).bind(user, accountId, day(at - 2 * DAY), insights.ok ? JSON.stringify(insightValues(insights.body)) : null, insights.ok ? null : insights.message, now()).run();
      if (profile.ok || insights.ok) await setState(user, accountId, { day_done: day(at) });
    }
  }

  // 2. Posts whose numbers are due, oldest-due first.
  const wanted = new Set(accounts.map(({ user, channel }) => key({ user, accountId: channel.accountId })));
  if (left() > 0 && wanted.size) {
    const due = (await env.DB.prepare(
      `SELECT user_id,account_id,media_id,media_type,posted_at FROM ig_media WHERE next_fetch_at<=? ${options.accountId ? 'AND user_id=? AND account_id=?' : ''} ORDER BY next_fetch_at LIMIT ?`,
    ).bind(...(options.accountId ? [at, options.user, options.accountId] : [at]), Math.max(1, left() * 2)).all<{
      user_id: string; account_id: string; media_id: string; media_type: string | null; posted_at: string | null;
    }>()).results;
    for (const media of due) {
      const account = { user: media.user_id, accountId: media.account_id };
      if (left() <= 0) break;
      if (!wanted.has(key(account)) || blocked.has(key(account))) continue;
      const token = await tokenFor(account.user, account.accountId);
      if (!token) { blocked.add(key(account)); continue; }
      const path = (metrics: string[]) => `${media.media_id}/insights?${new URLSearchParams({ metric: metrics.join(',') })}`;
      summary.calls++;
      let result = await graph(env, path(media.media_type === 'VIDEO' ? REEL_METRICS : CORE_METRICS), token);
      if (!result.ok && !result.auth && !result.transient && media.media_type === 'VIDEO' && left() > 0) { summary.calls++; result = await graph(env, path(CORE_METRICS), token); }
      if (!result.ok && result.auth) {
        await authFailed(account, accounts.find((a) => a.user === account.user && a.channel.accountId === account.accountId)?.channel, result);
        continue;
      }
      if (!result.ok && result.transient) { summary.errors.push(`Instagram is busy: ${result.message}`); break; }
      const time = now();
      if (!result.ok) {
        // Some posts have no insights (for example ones made before the account was a professional account), and some can no
        // longer be opened (deleted, or a collab post owned by someone else): the post waits a week, the others go on.
        summary.failed++;
        await env.DB.prepare('UPDATE ig_media SET metrics_error=?,fetched_at=?,next_fetch_at=? WHERE user_id=? AND account_id=? AND media_id=?')
          .bind(result.message, time, at + 7 * DAY, account.user, account.accountId, media.media_id).run();
        continue;
      }
      const metrics = JSON.stringify(insightValues(result.body));
      const posted = Date.parse(media.posted_at || '');
      await env.DB.batch([
        env.DB.prepare('UPDATE ig_media SET metrics=?,metrics_error=NULL,fetched_at=?,next_fetch_at=? WHERE user_id=? AND account_id=? AND media_id=?')
          .bind(metrics, time, nextFetchAt(media.posted_at, at), account.user, account.accountId, media.media_id),
        env.DB.prepare('INSERT OR REPLACE INTO ig_media_snapshots(user_id,account_id,media_id,fetched_at,age_hours,metrics) VALUES(?,?,?,?,?,?)')
          .bind(account.user, account.accountId, media.media_id, time, Number.isFinite(posted) ? Math.max(0, Math.round((at - posted) / HOUR)) : -1, metrics),
      ]);
      summary.refreshed++;
    }
  }
  return summary;
}

async function syncAccounts(env: Env, options: SyncOptions): Promise<Account[]> {
  const users = options.user ? [options.user] : (await env.DB.prepare(
    "SELECT DISTINCT user_id FROM credentials WHERE provider='instagram' OR provider LIKE 'instagram:%'",
  ).all<{ user_id: string }>()).results.map((row) => row.user_id);
  const accounts: Account[] = [];
  for (const user of users)
    for (const channel of await listInstagramChannels(env, user))
      if (!options.accountId || channel.accountId === options.accountId) accounts.push({ user, channel });
  return accounts;
}

const parse = (text: string | null) => { if (!text) return null; try { return JSON.parse(text); } catch { return null; } };

export const instagramStats = new Hono<AppEnv>();
instagramStats.use('*', requireSessionOrApiKey);
async function channelFor(env: Env, user: string, account: string | undefined) {
  if (account) return resolveInstagramChannel(env, user, account);
  const channels = await listInstagramChannels(env, user);
  const channel = channels.find((item) => item.isDefault) ?? channels[0];
  if (!channel) throw new AppError('Connect an Instagram account first.');
  return channel;
}
/** GET /api/instagram/stats?account=@name: posts with their latest numbers and history, and the account's days. */
instagramStats.get('/stats', async (c) => {
  const user = c.get('user').id;
  const channel = await channelFor(c.env, user, c.req.query('account'));
  const id = channel.accountId;
  const [state, media, snapshots, days] = await Promise.all([
    c.env.DB.prepare('SELECT listed_at,error,retry_at FROM ig_stats_state WHERE user_id=? AND account_id=?').bind(user, id).first<{ listed_at: number; error: string | null; retry_at: number }>(),
    c.env.DB.prepare('SELECT * FROM ig_media WHERE user_id=? AND account_id=? ORDER BY posted_at DESC').bind(user, id).all<any>(),
    c.env.DB.prepare('SELECT media_id,fetched_at,age_hours,metrics FROM ig_media_snapshots WHERE user_id=? AND account_id=? ORDER BY fetched_at').bind(user, id).all<any>(),
    c.env.DB.prepare('SELECT * FROM ig_account_days WHERE user_id=? AND account_id=? ORDER BY day DESC LIMIT 120').bind(user, id).all<any>(),
  ]);
  const history = new Map<string, unknown[]>();
  for (const row of snapshots.results) history.set(row.media_id, [...(history.get(row.media_id) || []), { fetchedAt: row.fetched_at, ageHours: row.age_hours, metrics: parse(row.metrics) }]);
  return c.json({
    account: { id, username: channel.username },
    state: { listedAt: state?.listed_at ? new Date(state.listed_at).toISOString() : null, error: state?.error || null },
    days: days.results.map((row) => ({ day: row.day, followers: row.followers_count, mediaCount: row.media_count, metrics: parse(row.metrics), metricsError: row.metrics_error || undefined })),
    media: media.results.map((row) => ({
      id: row.media_id, mediaType: row.media_type, permalink: row.permalink, shortcode: row.shortcode, thumbnailUrl: row.thumbnail_url,
      postedAt: row.posted_at, likeCount: row.like_count, commentsCount: row.comments_count, metrics: parse(row.metrics),
      metricsError: row.metrics_error || undefined, fetchedAt: row.fetched_at, history: history.get(row.media_id) || [],
    })),
  });
});
/** POST /api/instagram/stats/sync { account }: read this account's numbers now (for example right after reconnecting). */
instagramStats.post('/stats/sync', async (c) => {
  const user = c.get('user').id;
  const body = await c.req.json().catch(() => ({})) as { account?: string };
  const channel = await channelFor(c.env, user, body.account || c.req.query('account'));
  return c.json(await syncInstagramStats(c.env, { budget: 30, user, accountId: channel.accountId, force: true }));
});
