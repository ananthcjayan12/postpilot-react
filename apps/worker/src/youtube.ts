import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Env } from './env';
import { AppError } from './lib';
import { requireSessionOrApiKey } from './auth';
import { googleToken } from './oauth';
import { listYouTubeChannels, resolveYouTubeChannel, youtubeProviderFor } from './channels';

/**
 * YouTube Data API quota. Google gives the whole project (every connected channel together) a number of units per
 * day, 10,000 by default, reset at midnight Pacific time. An upload costs 1,600 units, a custom thumbnail 50, a stats
 * read 1. PostPilot counts what it spends so it can wait for the reset instead of failing, and so apps can show how
 * many uploads are left today.
 */
export const UPLOAD_UNITS = 1600;
export const THUMBNAIL_UNITS = 50;
export const DEFAULT_DAILY_UNITS = 10_000;
/** Marker in the error/last_error of a post that waits for the daily limit (apps look for it). */
export const QUOTA_WAIT = 'YouTube daily upload limit reached';

const PACIFIC = 'America/Los_Angeles';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: PACIFIC, year: 'numeric', month: '2-digit', day: '2-digit' });
const hourFormat = new Intl.DateTimeFormat('en-US', { timeZone: PACIFIC, hour: 'numeric', hourCycle: 'h23' });
/** The quota day (YYYY-MM-DD in Pacific time). */
export const pacificDay = (time = Date.now()) => dayFormat.format(time);
/** When the quota resets next: the coming midnight in Pacific time (07:00 or 08:00 UTC). */
export function nextQuotaReset(time = Date.now()) {
  const [y, m, d] = pacificDay(time).split('-').map(Number);
  for (const hour of [7, 8]) {
    const candidate = Date.UTC(y, m - 1, d + 1, hour);
    if (Number(hourFormat.format(candidate)) === 0) return candidate;
  }
  return Date.UTC(y, m - 1, d + 1, 8);
}
export const isQuotaWait = (error: unknown) => (error instanceof Error ? error.message : String(error)).includes(QUOTA_WAIT);
export const quotaWaitMessage = (time = Date.now()) =>
  `${QUOTA_WAIT}; it will post after the limit resets (${new Date(nextQuotaReset(time)).toISOString()}).`;

export async function dailyUnits(env: Env) {
  const row = await env.DB.prepare("SELECT value FROM app_config WHERE key='youtubeDailyUnits'").first<{ value: string }>();
  const value = Number(row?.value || env.YOUTUBE_DAILY_UNITS || DEFAULT_DAILY_UNITS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DAILY_UNITS;
}
export async function spendYouTubeUnits(env: Env, units: number, time = Date.now()) {
  await env.DB.prepare('INSERT INTO youtube_usage(day,units) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET units=units+excluded.units')
    .bind(pacificDay(time), units)
    .run();
}
/** Google said the quota is used up (perhaps by something else on the project): treat today as full. */
export async function markQuotaExhausted(env: Env, time = Date.now()) {
  const limit = await dailyUnits(env);
  await env.DB.prepare('INSERT INTO youtube_usage(day,units) VALUES(?,?) ON CONFLICT(day) DO UPDATE SET units=MAX(units,excluded.units)')
    .bind(pacificDay(time), limit)
    .run();
}
export async function youtubeQuota(env: Env, time = Date.now()) {
  const day = pacificDay(time);
  const [limit, row] = await Promise.all([
    dailyUnits(env),
    env.DB.prepare('SELECT units FROM youtube_usage WHERE day=?').bind(day).first<{ units: number }>(),
  ]);
  const used = Math.min(limit, row?.units ?? 0);
  return {
    day,
    usedUnits: used,
    dailyUnits: limit,
    uploadUnits: UPLOAD_UNITS,
    uploadsPerDay: Math.floor(limit / UPLOAD_UNITS),
    uploadsLeft: Math.max(0, Math.floor((limit - used) / UPLOAD_UNITS)),
    resetsAt: new Date(nextQuotaReset(time)).toISOString(),
  };
}

export const youtubeApi = new Hono<AppEnv>();
youtubeApi.use('*', requireSessionOrApiKey);

/** GET /api/youtube/quota: units used today, the daily units, and uploads left before the reset. */
youtubeApi.get('/quota', async (c) => c.json(await youtubeQuota(c.env)));
/** PUT /api/youtube/quota { dailyUnits }: the project's real daily units (Google Cloud → YouTube Data API → Quotas). */
youtubeApi.put('/quota', async (c) => {
  const { dailyUnits: units } = z.object({ dailyUnits: z.number().int().min(1000).max(100_000_000) }).parse(await c.req.json());
  await c.env.DB.prepare("INSERT INTO app_config(key,value) VALUES('youtubeDailyUnits',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(String(units))
    .run();
  return c.json(await youtubeQuota(c.env));
});

const STATS_TTL_MS = 30 * 60 * 1000;
const count = (value: unknown) => (value === undefined || value === null || value === '' ? null : Number(value));

/**
 * GET /api/youtube/stats?channel=<id or @handle>&videos=<id,id,…>: the channel's subscribers and views, its
 * subscribers a week ago, and each video's views, likes and comments. Read from YouTube at most every 30 minutes.
 */
youtubeApi.get('/stats', async (c) => {
  const user = c.get('user').id;
  const wanted = c.req.query('channel');
  const channels = await listYouTubeChannels(c.env, user);
  const channel = wanted ? await resolveYouTubeChannel(c.env, user, wanted) : (channels.find((item) => item.isDefault) ?? channels[0]);
  if (!channel) throw new AppError('Connect a YouTube channel first.');
  const videoIds = [...new Set(String(c.req.query('videos') || '').split(',').map((id) => id.trim()).filter((id) => /^[A-Za-z0-9_-]{6,20}$/.test(id)))].slice(0, 50);
  const time = Date.now();
  const keys = [`channel:${channel.channelId}`, ...videoIds.map((id) => `video:${id}`)];
  const cached = new Map<string, { data: any; fetchedAt: number }>();
  if (keys.length) {
    const rows = (await c.env.DB.prepare(`SELECT key,data,fetched_at FROM yt_stats WHERE user_id=? AND key IN (${keys.map(() => '?').join(',')})`)
      .bind(user, ...keys).all<{ key: string; data: string; fetched_at: number }>()).results;
    for (const row of rows) cached.set(row.key, { data: JSON.parse(row.data), fetchedAt: row.fetched_at });
  }
  const fresh = (key: string) => (cached.get(key)?.fetchedAt ?? 0) > time - STATS_TTL_MS;
  const staleVideos = videoIds.filter((id) => !fresh(`video:${id}`));
  const needChannel = !fresh(`channel:${channel.channelId}`);
  let error: string | undefined;
  if (needChannel || staleVideos.length) {
    try {
      const provider = await youtubeProviderFor(c.env, user, channel.isDefault ? null : channel.channelId);
      if (!provider) throw new AppError('This YouTube channel is no longer connected.');
      const headers = { Authorization: `Bearer ${await googleToken(c.env, user, provider)}` };
      const read = async (url: string) => {
        const response = await fetch(url, { headers });
        const body: any = await response.json().catch(() => ({}));
        if (!response.ok) throw new AppError(`YouTube: ${String(body?.error?.message || response.status).slice(0, 200)}`, 502);
        await spendYouTubeUnits(c.env, 1, time);
        return body;
      };
      const statements: D1PreparedStatement[] = [];
      const put = (key: string, data: unknown) => {
        cached.set(key, { data, fetchedAt: time });
        statements.push(c.env.DB.prepare('INSERT INTO yt_stats(user_id,key,data,fetched_at) VALUES(?,?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET data=excluded.data,fetched_at=excluded.fetched_at')
          .bind(user, key, JSON.stringify(data), time));
      };
      if (needChannel) {
        const body = await read(`https://www.googleapis.com/youtube/v3/channels?${new URLSearchParams({ part: 'statistics', id: channel.channelId })}`);
        const s = body.items?.[0]?.statistics ?? {};
        const data = { subscribers: s.hiddenSubscriberCount ? null : count(s.subscriberCount), views: count(s.viewCount), videos: count(s.videoCount) };
        put(`channel:${channel.channelId}`, data);
        statements.push(c.env.DB.prepare('INSERT INTO yt_channel_days(user_id,channel_id,day,subscribers,views) VALUES(?,?,?,?,?) ON CONFLICT(user_id,channel_id,day) DO UPDATE SET subscribers=excluded.subscribers,views=excluded.views')
          .bind(user, channel.channelId, pacificDay(time), data.subscribers, data.views));
      }
      if (staleVideos.length) {
        const body = await read(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({ part: 'statistics,status', id: staleVideos.join(',') })}`);
        const found = new Map<string, any>((body.items ?? []).map((item: any) => [item.id, item]));
        for (const id of staleVideos) {
          const item = found.get(id);
          put(`video:${id}`, item
            ? { views: count(item.statistics?.viewCount), likes: count(item.statistics?.likeCount), comments: count(item.statistics?.commentCount), privacy: item.status?.privacyStatus }
            : { missing: true });
        }
      }
      if (statements.length) await c.env.DB.batch(statements);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
  }
  const weekAgo = await c.env.DB.prepare('SELECT subscribers FROM yt_channel_days WHERE user_id=? AND channel_id=? AND day<=? AND subscribers IS NOT NULL ORDER BY day DESC LIMIT 1')
    .bind(user, channel.channelId, pacificDay(time - 7 * 86400000))
    .first<{ subscribers: number }>();
  const days = (await c.env.DB.prepare('SELECT day,subscribers,views FROM yt_channel_days WHERE user_id=? AND channel_id=? ORDER BY day DESC LIMIT 400')
    .bind(user, channel.channelId).all<{ day: string; subscribers: number | null; views: number | null }>()).results;
  const channelStats = cached.get(`channel:${channel.channelId}`);
  return c.json({
    channel: { id: channel.channelId, title: channel.title, handle: channel.handle, ...(channelStats?.data ?? {}), subscribersWeekAgo: weekAgo?.subscribers ?? null, fetchedAt: channelStats ? new Date(channelStats.fetchedAt).toISOString() : null },
    days,
    videos: Object.fromEntries(videoIds.filter((id) => cached.has(`video:${id}`)).map((id) => [id, { ...cached.get(`video:${id}`)!.data, fetchedAt: new Date(cached.get(`video:${id}`)!.fetchedAt).toISOString() }])),
    ...(error ? { error } : {}),
  });
});

/**
 * Once a day per channel (from the cron): subscribers and total views, so apps can show daily views and growth even
 * when nobody opened the stats. 1 unit per channel; a few channels per run.
 */
export async function snapshotYouTubeChannels(env: Env, budget = 3, time = Date.now()) {
  const users = (await env.DB.prepare("SELECT DISTINCT user_id FROM credentials WHERE provider='google' OR provider LIKE 'google:%'").all<{ user_id: string }>()).results;
  const day = pacificDay(time);
  for (const { user_id: user } of users) {
    for (const channel of await listYouTubeChannels(env, user)) {
      if (budget <= 0) return;
      const done = await env.DB.prepare('SELECT 1 FROM yt_channel_days WHERE user_id=? AND channel_id=? AND day=?').bind(user, channel.channelId, day).first();
      if (done) continue;
      budget -= 1;
      try {
        const provider = await youtubeProviderFor(env, user, channel.isDefault ? null : channel.channelId);
        if (!provider) continue;
        const response = await fetch(`https://www.googleapis.com/youtube/v3/channels?${new URLSearchParams({ part: 'statistics', id: channel.channelId })}`, {
          headers: { Authorization: `Bearer ${await googleToken(env, user, provider)}` },
        });
        const body: any = await response.json().catch(() => ({}));
        await spendYouTubeUnits(env, 1, time);
        const s = body.items?.[0]?.statistics;
        // A failed read still writes the day (with no numbers), so a broken channel is not retried every 5 minutes.
        await env.DB.prepare('INSERT INTO yt_channel_days(user_id,channel_id,day,subscribers,views) VALUES(?,?,?,?,?) ON CONFLICT(user_id,channel_id,day) DO NOTHING')
          .bind(user, channel.channelId, day, response.ok && s && !s.hiddenSubscriberCount ? count(s.subscriberCount) : null, response.ok && s ? count(s.viewCount) : null)
          .run();
      } catch (error) {
        console.warn('YouTube channel snapshot failed', error instanceof Error ? error.message : error);
      }
    }
  }
}
