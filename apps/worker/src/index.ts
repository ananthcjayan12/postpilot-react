import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ZodError } from 'zod';
import type { AppEnv, Env } from './env';
import { AppError } from './lib';
import { auth, requireSession } from './auth';
import { apiKeys } from './api-keys';
import { oauth } from './oauth';
import { media, mediaResponse, cleanupUploads } from './media';
import { api, dispatch } from './posts';
import { companion, expireJobs } from './companion';
import { gemini } from './gemini';
import { connect, cleanupConnect } from './connect';
import { instagramStats, syncInstagramStats } from './stats';
import { snapshotYouTubeChannels, youtubeApi } from './youtube';
import { metaCallbacks } from './meta-callbacks';
export { PublishPost } from './publish';
export const app = new Hono<AppEnv>();
app.use(
  '/api/*',
  bodyLimit({
    maxSize: 9 * 1024 * 1024,
    onError: (c) => c.json({ error: 'Request body is too large.' }, 413),
  }),
);
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  // A page may relax this (the Allow form needs its Origin sent: no-referrer makes browsers send Origin: null).
  if (!c.res.headers.has('Referrer-Policy')) c.header('Referrer-Policy', 'no-referrer');
  if (c.req.path.startsWith('/api/')) c.header('Cache-Control', 'no-store');
});
app.get('/health', (c) => c.json({ ok: true, service: 'postpilot-worker' }));
app.route('/api/auth', auth);
app.route('/api/keys', apiKeys);
app.route('/api/oauth', oauth);
app.route('/api/connect', connect);
app.route('/api/meta', metaCallbacks);
app.route('/api/media', media);
app.route('/api/ai', gemini);
app.route('/api/companion', companion);
app.route('/api/instagram', instagramStats);
app.route('/api/youtube', youtubeApi);
app.route('/api', api);
app.on(['GET', 'HEAD'], '/media-files/:id', requireSession, (c) =>
  mediaResponse(c.req.raw, c.env, c.req.param('id')!, c.get('user').id),
);
app.on(['GET', 'HEAD'], '/media-delivery/:id', (c) => mediaResponse(c.req.raw, c.env, c.req.param('id')));
app.all('/api/*', (c) => c.json({ error: 'API route not found.' }, 404));
app.all('/media-files/*', (c) => c.json({ error: 'Media route not found.' }, 404));
app.all('/media-delivery/*', (c) => c.json({ error: 'Media route not found.' }, 404));
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));
app.onError((error, c) => {
  if (error instanceof ZodError) return c.json({ error: 'Invalid request.', details: error.flatten() }, 400);
  if (error instanceof AppError) return c.json({ error: error.message }, error.status as 400);
  console.error('Request failed', error.name);
  return c.json({ error: 'Unexpected server error.' }, 500);
});
export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Instagram stats every 5 minutes, a few reads at a time, apart from publishing so it can never hold it up.
    if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 2)
      ctx.waitUntil(syncInstagramStats(env, { budget: 8 }).catch((error) => console.error('Instagram stats sync failed', error instanceof Error ? error.message : error)));
    if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 4)
      ctx.waitUntil(snapshotYouTubeChannels(env).catch((error) => console.error('YouTube snapshot failed', error instanceof Error ? error.message : error)));
    ctx.waitUntil(
      (async () => {
        await dispatch(env);
        await cleanupUploads(env);
        await expireJobs(env);
        await cleanupConnect(env);
        await env.DB.prepare("DELETE FROM companion_jobs WHERE expires_at<?").bind(Date.now()-7*86400000).run();
        await env.DB.batch([
          env.DB.prepare('DELETE FROM sessions WHERE expires_at<?').bind(Date.now()),
          env.DB.prepare('DELETE FROM oauth_states WHERE expires_at<?').bind(Date.now()),
        ]);
      })(),
    );
  },
};
