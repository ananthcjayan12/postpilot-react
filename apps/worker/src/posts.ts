import { Hono } from 'hono';
import { z } from 'zod';
import { postInput, settingsInput, defaultSettings, shortsEligibility, thumbnailIs1KOnly } from '@postpilot/shared';
import type { AppEnv, Env, PostRow, Target } from './env';
import { AppError, getCredential, now, saveCredential } from './lib';
import { requireSessionOrApiKey } from './auth';
import { listInstagramChannels, listYouTubeChannels, resolveInstagramChannel, resolveYouTubeChannel } from './channels';
import { youtubeQuota } from './youtube';
export const api = new Hono<AppEnv>();
api.use('*', requireSessionOrApiKey);
api.get('/posts/:id', async (c) => {
  const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id=? AND user_id=?')
    .bind(c.req.param('id'), c.get('user').id).first<PostRow>();
  if (!post) throw new AppError('Post not found.', 404);
  return c.json(await postJson(c.env, post));
});
async function validatePostMedia(env: Env, user: string, v: { mediaId: string; carouselMediaIds: string[]; platforms: string[]; youtubeFormat: string; videoMetadata?: Parameters<typeof shortsEligibility>[0] }) {
  const ids = [v.mediaId, ...v.carouselMediaIds];
  if (new Set(ids).size !== ids.length) throw new AppError('Choose each carousel image only once.');
  const rows = (await env.DB.prepare(`SELECT id,mime FROM media WHERE user_id=? AND id IN (${ids.map(() => '?').join(',')})`).bind(user, ...ids).all<{ id: string; mime: string }>()).results;
  if (rows.length !== ids.length) throw new AppError('Select uploaded media you own.');
  const media = rows.find((row) => row.id === v.mediaId)!;
  if (v.carouselMediaIds.length) {
    if (!v.platforms.includes('instagram') || v.platforms.length !== 1)
      throw new AppError('Carousels currently publish to Instagram only.');
    if (ids.some((id) => !rows.find((row) => row.id === id)?.mime.startsWith('image/')))
      throw new AppError('Choose images for every carousel slide.');
  }
  if (v.platforms.includes('youtube')) {
    if (!media.mime.startsWith('video/')) throw new AppError('YouTube requires a video. Use an image as its thumbnail.');
    if (v.youtubeFormat === 'short') {
      const error = shortsEligibility(v.videoMetadata);
      if (error) throw new AppError(error);
    }
  }
  return media;
}
/**
 * The trial-reel choice to store: only for an Instagram reel (one video, Instagram only). Omitted on an edit keeps
 * what the post had, so older clients do not clear it; null clears it.
 */
function postTrial(v: { instagramTrial?: 'manual' | 'performance' | null; platforms: string[]; carouselMediaIds: string[] }, media: { mime: string }, previous: string | null) {
  const trial = v.instagramTrial === undefined ? previous : v.instagramTrial;
  if (!trial) return null;
  if (!v.platforms.includes('instagram') || v.platforms.length !== 1) throw new AppError('A trial reel posts to Instagram only.');
  if (v.carouselMediaIds.length || !media.mime.startsWith('video/')) throw new AppError('Only a reel (a video) can be an Instagram trial reel.');
  return trial;
}
/** The YouTube channel a post input names, checked against the connected channels. */
async function postYouTubeChannel(env: Env, user: string, v: { youtubeChannel?: string | null; platforms: string[] }) {
  if (!v.youtubeChannel) return null;
  if (!v.platforms.includes('youtube')) throw new AppError('youtubeChannel needs the youtube platform.');
  return resolveYouTubeChannel(env, user, v.youtubeChannel);
}
/** The Instagram channel a post input names, checked against the connected accounts. */
async function postChannel(env: Env, user: string, v: { instagramAccount?: string | null; platforms: string[] }) {
  if (!v.instagramAccount) return null;
  if (!v.platforms.includes('instagram')) throw new AppError('instagramAccount needs the instagram platform.');
  return resolveInstagramChannel(env, user, v.instagramAccount);
}
export async function postJson(env: Env, p: PostRow, suppliedTargets?: Target[]) {
  const targets =
    suppliedTargets ||
    (await env.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(p.id).all<Target>()).results;
  const youtubeTarget = targets.find((target) => target.platform === 'youtube');
  const youtubeData = youtubeTarget ? JSON.parse(youtubeTarget.data) : {};
  return {
    id: p.id,
    title: p.title,
    caption: p.caption,
    mediaId: p.media_id,
    carouselMediaIds: JSON.parse(p.carousel_media_ids || '[]'),
    platforms: targets.map((t) => t.platform),
    status: p.status,
    scheduledFor: p.scheduled_for || undefined,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    attempts: p.attempts,
    lastError: p.last_error || undefined,
    results: Object.fromEntries(
      targets
        .filter((t) => ['success', 'failed', 'review'].includes(t.status))
        .map((t) => {
          const d = JSON.parse(t.data);
          return [
            t.platform,
            { ok: t.status === 'success', id: d.id, url: d.url, error: t.error || undefined },
          ];
        }),
    ),
    youtubeFormat: youtubeData.youtubeFormat || 'video',
    hashtags: p.hashtags || '',
    thumbnailMediaId: p.thumbnail_media_id || undefined,
    thumbnailText: p.thumbnail_text || '',
    thumbnailIdeas: p.thumbnail_ideas || '',
    instagramAccount: p.instagram_account
      ? { id: p.instagram_account, username: p.instagram_username || undefined }
      : undefined,
    instagramTrial: p.instagram_trial === 'manual' || p.instagram_trial === 'performance' ? p.instagram_trial : null,
    aiGenerated: p.ai_generated === 1,
    youtubeChannel: p.youtube_channel ? { id: p.youtube_channel } : undefined,
    youtubePrivacy: p.youtube_privacy || 'public',
    targetStatuses: Object.fromEntries(targets.map((t) => [t.platform, t.status])),
  };
}
api.get('/posts', async (c) => {
  const user = c.get('user').id;
  const posts = (
    await c.env.DB.prepare('SELECT * FROM posts WHERE user_id=? ORDER BY created_at DESC')
      .bind(user)
      .all<PostRow>()
  ).results;
  const targets = (
    await c.env.DB.prepare('SELECT t.* FROM targets t JOIN posts p ON p.id=t.post_id WHERE p.user_id=?')
      .bind(user)
      .all<Target>()
  ).results;
  const grouped = new Map<string, Target[]>();
  for (const t of targets) grouped.set(t.post_id, [...(grouped.get(t.post_id) || []), t]);
  return c.json(await Promise.all(posts.map((p) => postJson(c.env, p, grouped.get(p.id) || []))));
});
api.post('/posts', async (c) => {
  const v = postInput.parse(await c.req.json()),
    user = c.get('user').id;
  const media = await validatePostMedia(c.env, user, v);
  const channel = await postChannel(c.env, user, v);
  const ytChannel = await postYouTubeChannel(c.env, user, v);
  const trial = postTrial(v, media, null);
  if (v.thumbnailMediaId) {
    const thumbnail = await c.env.DB.prepare("SELECT id,mime,size FROM media WHERE id=? AND user_id=? AND mime LIKE 'image/%'").bind(v.thumbnailMediaId, user).first<{id: string; mime: string; size: number}>();
    if (!thumbnail) throw new AppError('Select a valid thumbnail image.');
    if (v.platforms.includes('youtube') && (!['image/jpeg', 'image/png'].includes(thumbnail.mime) || thumbnail.size > 50 * 1024 ** 2)) throw new AppError('YouTube thumbnails must be JPG or PNG and at most 50 MB.');
  }
  if (v.action === 'schedule' && (!v.scheduledFor || Date.parse(v.scheduledFor) <= Date.now()))
    throw new AppError('Choose a future schedule time.');
  const id = crypto.randomUUID(),
    time = now(),
    status = v.action === 'draft' ? 'draft' : v.action === 'schedule' ? 'scheduled' : 'publishing';
  const statements = [
    c.env.DB.prepare(
      'INSERT INTO posts(id,user_id,media_id,title,caption,status,scheduled_for,created_at,updated_at,attempts,hashtags,thumbnail_media_id,thumbnail_text,thumbnail_ideas,carousel_media_ids,instagram_account,instagram_username,instagram_trial,youtube_channel,youtube_privacy,ai_generated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).bind(
      id,
      user,
      v.mediaId,
      v.title,
      v.caption,
      status,
      v.action === 'schedule' ? v.scheduledFor! : null,
      time,
      time,
      v.action === 'publish' ? 1 : 0,
      v.hashtags,
      v.thumbnailMediaId || null,
      v.thumbnailText ?? '',
      v.thumbnailIdeas ?? '',
      JSON.stringify(v.carouselMediaIds),
      channel?.accountId ?? null,
      channel?.username ?? null,
      trial,
      ytChannel?.channelId ?? null,
      v.platforms.includes('youtube') ? v.youtubePrivacy ?? null : null,
      v.aiGenerated ? 1 : null,
    ),
    ...v.platforms.map((p) =>
      c.env.DB.prepare('INSERT INTO targets(post_id,platform,data) VALUES(?,?,?)').bind(
        id,
        p,
        JSON.stringify(p === 'youtube' ? { youtubeFormat: v.youtubeFormat } : {}),
      ),
    ),
  ];
  if (v.action === 'publish')
    statements.push(
      c.env.DB.prepare('INSERT INTO runs(id,post_id,created_at) VALUES(?,?,?)').bind(
        crypto.randomUUID(),
        id,
        time,
      ),
    );
  await c.env.DB.batch(statements);
  if (v.action === 'publish') c.executionCtx.waitUntil(dispatch(c.env));
  return c.json(
    await postJson(
      c.env,
      (await c.env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first<PostRow>())!,
    ),
    201,
  );
});
api.put('/posts/:id', async (c) => {
  const v = postInput.parse(await c.req.json());
  if (v.action === 'publish') throw new AppError('Save the project before publishing it.', 400);
  const id = c.req.param('id'),
    user = c.get('user').id;
  const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id=? AND user_id=?')
    .bind(id, user)
    .first<PostRow>();
  if (!post) throw new AppError('Post not found.', 404);
  if (!['draft', 'scheduled'].includes(post.status))
    throw new AppError('Only draft or scheduled projects can be edited.', 409);
  const active = await c.env.DB.prepare(
    "SELECT id FROM runs WHERE post_id=? AND status IN ('pending','dispatched')",
  )
    .bind(id)
    .first();
  if (active) throw new AppError('This project is currently publishing and cannot be edited.', 409);
  const media = await validatePostMedia(c.env, user, v);
  const channel = await postChannel(c.env, user, v);
  const ytChannel = await postYouTubeChannel(c.env, user, v);
  const trial = postTrial(v, media, post.instagram_trial ?? null);
  if (v.thumbnailMediaId) {
    const thumbnail = await c.env.DB.prepare("SELECT id,mime,size FROM media WHERE id=? AND user_id=? AND mime LIKE 'image/%'").bind(v.thumbnailMediaId, user).first<{id: string; mime: string; size: number}>();
    if (!thumbnail) throw new AppError('Select a valid thumbnail image.');
    if (v.platforms.includes('youtube') && (!['image/jpeg', 'image/png'].includes(thumbnail.mime) || thumbnail.size > 50 * 1024 ** 2)) throw new AppError('YouTube thumbnails must be JPG or PNG and at most 50 MB.');
  }
  if (v.action === 'schedule' && (!v.scheduledFor || Date.parse(v.scheduledFor) <= Date.now()))
    throw new AppError('Choose a future schedule time.');
  const time = now();
  await c.env.DB.batch([
    c.env.DB.prepare(
      'UPDATE posts SET media_id=?,title=?,caption=?,status=?,scheduled_for=?,updated_at=?,last_error=NULL,hashtags=?,thumbnail_media_id=?,thumbnail_text=?,thumbnail_ideas=?,carousel_media_ids=?,instagram_account=?,instagram_username=?,instagram_trial=?,youtube_channel=?,youtube_privacy=?,ai_generated=? WHERE id=? AND user_id=?',
    ).bind(
      v.mediaId,
      v.title,
      v.caption,
      v.action === 'schedule' ? 'scheduled' : 'draft',
      v.action === 'schedule' ? v.scheduledFor! : null,
      time,
      v.hashtags,
      v.thumbnailMediaId || null,
      v.thumbnailText ?? post.thumbnail_text ?? '',
      v.thumbnailIdeas ?? post.thumbnail_ideas ?? '',
      JSON.stringify(v.carouselMediaIds),
      channel?.accountId ?? null,
      channel?.username ?? null,
      trial,
      ytChannel?.channelId ?? null,
      v.platforms.includes('youtube') ? v.youtubePrivacy ?? post.youtube_privacy ?? null : null,
      v.aiGenerated === undefined ? post.ai_generated ?? null : v.aiGenerated ? 1 : null,
      id,
      user,
    ),
    c.env.DB.prepare('DELETE FROM targets WHERE post_id=?').bind(id),
    ...v.platforms.map((platform) =>
      c.env.DB.prepare('INSERT INTO targets(post_id,platform,data) VALUES(?,?,?)').bind(
        id,
        platform,
        JSON.stringify(platform === 'youtube' ? { youtubeFormat: v.youtubeFormat } : {}),
      ),
    ),
  ]);
  return c.json(
    await postJson(
      c.env,
      (await c.env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first<PostRow>())!,
    ),
  );
});
api.post('/posts/:id/:action', async (c) => {
  if (!['publish', 'retry'].includes(c.req.param('action'))) throw new AppError('Not found.', 404);
  const id = c.req.param('id'),
    user = c.get('user').id;
  const post = await c.env.DB.prepare('SELECT * FROM posts WHERE id=? AND user_id=?')
    .bind(id, user)
    .first<PostRow>();
  if (!post) throw new AppError('Post not found.', 404);
  // YouTube uploads resume their own session, so a YouTube review never blocks a retry.
  const uncertain = await c.env.DB.prepare(
    "SELECT platform FROM targets WHERE post_id=? AND status='review' AND platform!='youtube'",
  )
    .bind(id)
    .first();
  if (uncertain)
    throw new AppError(
      'A provider outcome needs review. Verify the remote account before taking further action.',
      409,
    );
  if (!['published', 'publishing'].includes(post.status)) {
    const runId = crypto.randomUUID();
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO runs(id,post_id,created_at) SELECT ?,id,? FROM posts WHERE id=? AND user_id=? AND status NOT IN ('published','publishing') AND NOT EXISTS(SELECT 1 FROM runs WHERE post_id=? AND status IN ('pending','dispatched'))",
      ).bind(runId, now(), id, user, id),
      c.env.DB.prepare(
        "UPDATE posts SET status='publishing',last_error=NULL,attempts=attempts+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM runs WHERE id=?)",
      ).bind(now(), id, runId),
      c.env.DB.prepare(
        "UPDATE targets SET status='pending',error=NULL,data=CASE WHEN platform='instagram' THEN '{}' ELSE data END WHERE post_id=? AND (status='failed' OR (platform='youtube' AND status='review')) AND EXISTS(SELECT 1 FROM runs WHERE id=?)",
      ).bind(id, runId),
    ]);
    c.executionCtx.waitUntil(dispatch(c.env));
  }
  return c.json(
    await postJson(
      c.env,
      (await c.env.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first<PostRow>())!,
    ),
  );
});
api.post('/posts/:id/targets/:platform/resolve', async (c) => {
  const { outcome, remoteId, confirmation } = z
    .object({
      outcome: z.enum(['published', 'not_published']),
      remoteId: z.string().max(200).optional(),
      confirmation: z.literal('I checked the provider account'),
    })
    .parse(await c.req.json());
  const id = c.req.param('id'),
    platform = c.req.param('platform'),
    user = c.get('user').id;
  const post = await c.env.DB.prepare('SELECT id FROM posts WHERE id=? AND user_id=?').bind(id, user).first();
  if (!post) throw new AppError('Post not found.', 404);
  if (outcome === 'published' && !remoteId)
    throw new AppError('Enter the provider post/video ID to confirm publication.');
  const active = await c.env.DB.prepare(
    "SELECT id FROM runs WHERE post_id=? AND status IN ('pending','dispatched')",
  )
    .bind(id)
    .first();
  if (active) throw new AppError('Wait for the current publishing run to finish.', 409);
  const changed = await c.env.DB.prepare(
    "UPDATE targets SET status=?,data=?,error=? WHERE post_id=? AND platform=? AND status='review'",
  )
    .bind(
      outcome === 'published' ? 'success' : 'failed',
      JSON.stringify(
        outcome === 'published'
          ? { id: remoteId, manuallyVerified: true, verifiedAt: now() }
          : { manuallyVerifiedAbsent: true },
      ),
      outcome === 'published' ? null : 'Owner verified not published; ready to retry.',
      id,
      platform,
    )
    .run();
  if (!changed.meta.changes) throw new AppError('This target does not need review.', 409);
  await c.env.DB.prepare(
    "UPDATE posts SET status=CASE WHEN NOT EXISTS(SELECT 1 FROM targets WHERE post_id=? AND status!='success') THEN 'published' WHEN EXISTS(SELECT 1 FROM targets WHERE post_id=? AND status='success') THEN 'partial' ELSE 'failed' END,last_error=NULL,updated_at=? WHERE id=?",
  )
    .bind(id, id, now(), id)
    .run();
  return c.json({ ok: true, confirmation });
});
api.delete('/posts/:id/targets/:platform', async (c) => {
  const id = c.req.param('id'), platform = c.req.param('platform'), user = c.get('user').id;
  if (!['youtube', 'instagram', 'facebook'].includes(platform)) throw new AppError('Unknown provider.', 404);
  const target = await c.env.DB.prepare('SELECT t.*,p.instagram_account,p.youtube_channel FROM targets t JOIN posts p ON p.id=t.post_id WHERE t.post_id=? AND t.platform=? AND p.user_id=?')
    .bind(id, platform, user).first<Target & { instagram_account: string | null; youtube_channel: string | null }>();
  if (!target) throw new AppError('Provider result not found.', 404);
  const data = JSON.parse(target.data || '{}');
  if (!data.id) throw new AppError('This provider has no published item to delete.', 409);
  const { deletePublishedTarget } = await import('./publish');
  await deletePublishedTarget(c.env, user, platform, data.id, target.instagram_account, target.youtube_channel);
  await c.env.DB.prepare("UPDATE targets SET status='deleted',error=NULL,data=? WHERE post_id=? AND platform=?")
    .bind(JSON.stringify({ ...data, deletedAt: now() }), id, platform).run();
  await c.env.DB.prepare("UPDATE posts SET status=CASE WHEN EXISTS(SELECT 1 FROM targets WHERE post_id=? AND status='success') THEN 'partial' ELSE 'failed' END,updated_at=? WHERE id=?")
    .bind(id, now(), id).run();
  return c.json({ ok: true });
});
api.get('/accounts', async (c) => {
  const user = c.get('user').id,
    rows = (
      await c.env.DB.prepare('SELECT platform,data FROM accounts WHERE user_id=?')
        .bind(user)
        .all<{ platform: string; data: string }>()
    ).results;
  const accounts: any = Object.fromEntries(
    ['youtube', 'instagram', 'facebook'].map((p) => [p, { platform: p, connected: false }]),
  );
  // Extra Instagram channels ('instagram:<id>') are listed in instagramChannels, not here.
  for (const row of rows) if (row.platform in accounts) accounts[row.platform] = JSON.parse(row.data);

  const providers = new Set(
    (
      await c.env.DB.prepare('SELECT provider FROM credentials WHERE user_id=?')
        .bind(user)
        .all<{ provider: string }>()
    ).results.map((row) => row.provider),
  );
  if (!providers.has('instagram')) {
    accounts.instagram = {
      platform: 'instagram',
      connected: false,
      detail: rows.some((row) => row.platform === 'instagram')
        ? 'Reconnect Instagram using direct Instagram Login.'
        : undefined,
    };
  }
  if (!providers.has('facebook') && !providers.has('meta')) {
    accounts.facebook = { platform: 'facebook', connected: false };
  }

  return c.json({
    accounts,
    instagramChannels: await listInstagramChannels(c.env, user),
    youtubeChannels: await listYouTubeChannels(c.env, user),
    readiness: {
      googleConfigured: !!(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET),
      facebookConfigured: !!(
        (c.env.FACEBOOK_APP_ID || c.env.META_APP_ID) &&
        (c.env.FACEBOOK_APP_SECRET || c.env.META_APP_SECRET)
      ),
      instagramConfigured: !!(c.env.INSTAGRAM_APP_ID && c.env.INSTAGRAM_APP_SECRET),
      publicMediaUrlConfigured: c.env.APP_ORIGIN.startsWith('https://'),
      publicBaseUrl: c.env.APP_ORIGIN,
    },
  });
});
// Instagram accounts this workspace can publish to (default first). Name one in a post's instagramAccount.
api.get('/channels', async (c) => {
  const user = c.get('user').id;
  const [instagram, youtube] = await Promise.all([listInstagramChannels(c.env, user), listYouTubeChannels(c.env, user)]);
  return c.json({ instagram, youtube, youtubeQuota: await youtubeQuota(c.env) });
});
api.get('/analytics', async (c) => {
  const user = c.get('user').id;
  const counts: any = { draft: 0, scheduled: 0, publishing: 0, published: 0, partial: 0, failed: 0 };
  for (const r of (
    await c.env.DB.prepare('SELECT status,COUNT(*) AS n FROM posts WHERE user_id=? GROUP BY status')
      .bind(user)
      .all<{ status: string; n: number }>()
  ).results)
    counts[r.status] = r.n;
  const platforms: any = { youtube: 0, instagram: 0, facebook: 0 };
  for (const r of (
    await c.env.DB.prepare(
      'SELECT t.platform,COUNT(*) AS n FROM targets t JOIN posts p ON p.id=t.post_id WHERE p.user_id=? GROUP BY t.platform',
    )
      .bind(user)
      .all<{ platform: string; n: number }>()
  ).results)
    platforms[r.platform] = r.n;
  const recent = (
    await c.env.DB.prepare(
      "SELECT substr(created_at,1,10) AS date,SUM(status='published') AS published,SUM(status='scheduled') AS scheduled FROM posts WHERE user_id=? GROUP BY date ORDER BY date DESC LIMIT 14",
    )
      .bind(user)
      .all()
  ).results.reverse();
  return c.json({
    total: Object.values(counts).reduce((a: any, b: any) => a + b, 0),
    counts,
    platforms,
    recent,
  });
});
api.get('/settings', async (c) => {
  const row = await c.env.DB.prepare('SELECT data FROM settings WHERE user_id=?')
    .bind(c.get('user').id)
    .first<{ data: string }>();
  const geminiConfigured = !!(await getCredential(c.env, c.get('user').id, 'gemini'));
  const openaiConfigured = !!(await getCredential(c.env, c.get('user').id, 'openai'));
  const saved = row ? JSON.parse(row.data) : {};
  return c.json({ ...defaultSettings, ...saved, aiRoutes: { ...defaultSettings.aiRoutes, ...(saved.aiRoutes || {}) }, contentLanguage: { ...defaultSettings.contentLanguage, ...(saved.contentLanguage || {}) }, geminiConfigured, openaiConfigured });
});
api.put('/settings', async (c) => {
  const value = settingsInput.parse(await c.req.json());
  const { geminiApiKey, openaiApiKey, ...preferences } = value;
  if (thumbnailIs1KOnly(preferences.aiRoutes.thumbnail) && preferences.aiRoutes.thumbnailResolution !== '1K')
    throw new AppError('The selected thumbnail model supports only 1K output.');
  if (geminiApiKey) await saveCredential(c.env, c.get('user').id, 'gemini', { apiKey: geminiApiKey });
  if (geminiApiKey === null) await c.env.DB.prepare('DELETE FROM credentials WHERE user_id=? AND provider=?').bind(c.get('user').id, 'gemini').run();
  if (openaiApiKey) await saveCredential(c.env, c.get('user').id, 'openai', { apiKey: openaiApiKey });
  if (openaiApiKey === null) await c.env.DB.prepare('DELETE FROM credentials WHERE user_id=? AND provider=?').bind(c.get('user').id, 'openai').run();
  await c.env.DB.prepare(
    'INSERT INTO settings(user_id,data) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data',
  )
    .bind(c.get('user').id, JSON.stringify(preferences))
    .run();
  return c.json({ ...preferences, geminiConfigured: geminiApiKey ? true : !!(await getCredential(c.env, c.get('user').id, 'gemini')), openaiConfigured: openaiApiKey ? true : !!(await getCredential(c.env, c.get('user').id, 'openai')) });
});
export const AUTO_RESUME_MAX_ATTEMPTS = 6;
export const AUTO_RESUME_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * Re-queues posts whose only unfinished target is a YouTube upload that stopped for a
 * transient reason. The new run resumes the same resumable session, so this cannot duplicate.
 */
export async function resumeInterruptedYouTube(env: Env) {
  const cutoff = new Date(Date.now() - AUTO_RESUME_COOLDOWN_MS).toISOString();
  const candidates = (
    await env.DB.prepare(
      `SELECT p.id FROM posts p JOIN targets t ON t.post_id=p.id AND t.platform='youtube'
       WHERE p.status IN ('failed','partial') AND p.attempts<? AND p.updated_at<=?
         AND t.status='failed' AND json_extract(t.data,'$.autoResume')=1
         AND NOT EXISTS(SELECT 1 FROM targets o WHERE o.post_id=p.id AND o.platform!='youtube' AND o.status NOT IN ('success','pending'))
         AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.post_id=p.id AND r.status IN ('pending','dispatched'))
       ORDER BY p.updated_at LIMIT 10`,
    )
      .bind(AUTO_RESUME_MAX_ATTEMPTS, cutoff)
      .all<{ id: string }>()
  ).results;
  for (const p of candidates) {
    const runId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO runs(id,post_id,created_at) SELECT ?,id,? FROM posts WHERE id=? AND status IN ('failed','partial') AND NOT EXISTS(SELECT 1 FROM runs WHERE post_id=? AND status IN ('pending','dispatched'))",
      ).bind(runId, now(), p.id, p.id),
      env.DB.prepare(
        "UPDATE posts SET status='publishing',last_error=NULL,attempts=attempts+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM runs WHERE id=?)",
      ).bind(now(), p.id, runId),
      env.DB.prepare(
        "UPDATE targets SET status='pending',error=NULL WHERE post_id=? AND platform='youtube' AND status='failed' AND EXISTS(SELECT 1 FROM runs WHERE id=?)",
      ).bind(p.id, runId),
    ]);
  }
}
export async function dispatch(env: Env) {
  const due = (
    await env.DB.prepare(
      "SELECT p.id FROM posts p LEFT JOIN settings s ON s.user_id=p.user_id WHERE p.status='scheduled' AND p.scheduled_for<=? AND COALESCE(json_extract(s.data,'$.schedulerEnabled'),1)=1 ORDER BY p.scheduled_for LIMIT 20",
    )
      .bind(now())
      .all<{ id: string }>()
  ).results;
  for (const p of due) {
    const runId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO runs(id,post_id,created_at) SELECT ?,id,? FROM posts WHERE id=? AND status='scheduled' AND NOT EXISTS(SELECT 1 FROM runs WHERE post_id=? AND status IN ('pending','dispatched'))",
      ).bind(runId, now(), p.id, p.id),
      env.DB.prepare(
        "UPDATE posts SET status='publishing',attempts=attempts+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM runs WHERE id=?)",
      ).bind(now(), p.id, runId),
    ]);
  }
  await resumeInterruptedYouTube(env);
  const pending = (
    await env.DB.prepare("SELECT id FROM runs WHERE status='pending' ORDER BY created_at LIMIT 20").all<{
      id: string;
    }>()
  ).results;
  for (const run of pending) {
    // createBatch is idempotent for retained IDs; D1 retains the permanent dispatch record.
    try {
      await env.PUBLISH.createBatch([{ id: run.id, params: { runId: run.id } }]);
      await env.DB.prepare(
        "UPDATE runs SET status='dispatched',dispatched_at=? WHERE id=? AND status='pending'",
      )
        .bind(now(), run.id)
        .run();
    } catch {
      console.warn('Publishing dispatch will retry', run.id);
    }
  }
  const active = (
    await env.DB.prepare(
      "SELECT id,post_id FROM runs WHERE status='dispatched' ORDER BY dispatched_at LIMIT 20",
    ).all<{ id: string; post_id: string }>()
  ).results;
  for (const r of active) {
    try {
      const instance = await env.PUBLISH.get(r.id);
      const state = await instance.status();
      if (['errored', 'terminated'].includes(state.status))
        await env.DB.batch([
          // An interrupted YouTube upload is safely resumable; mark it for automatic resume.
          env.DB.prepare(
            "UPDATE targets SET status='failed',error='YouTube upload interrupted; it will resume from the last confirmed byte.',data=json_set(data,'$.autoResume',json('true')) WHERE post_id=? AND platform='youtube' AND status NOT IN ('success','failed','review')",
          ).bind(r.post_id),
          env.DB.prepare(
            "UPDATE targets SET status='review',error='Publishing execution stopped; verify remote results before retrying.' WHERE post_id=? AND status NOT IN ('success','failed','review')",
          ).bind(r.post_id),
          env.DB.prepare(
            "UPDATE posts SET status=CASE WHEN EXISTS(SELECT 1 FROM targets WHERE post_id=? AND status='success') THEN 'partial' ELSE 'failed' END,last_error='Publishing execution stopped; review provider outcomes.',updated_at=? WHERE id=?",
          ).bind(r.post_id, now(), r.post_id),
          env.DB.prepare("UPDATE runs SET status='failed',finished_at=? WHERE id=?").bind(now(), r.id),
        ]);
    } catch {
      console.warn('Workflow reconciliation will retry', r.id);
    }
  }
}
