import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv, Env } from './env';
import { optionalSession, requireSessionOrApiKey, startState } from './auth';
import { AppError, hash, now, random } from './lib';
import { googleAuthorizeUrl, instagramAuthorizeUrl } from './oauth';

/**
 * Connecting from another app (e.g. PractiReel) so nobody has to open PostPilot:
 * - App pairing: the app sends the owner to GET /api/connect/app; the owner clicks Allow; the app gets a
 *   one-time code on its redirect_uri and exchanges it (server to server) for an API key.
 * - Instagram connect links: the app (with its key) asks POST /api/connect/instagram for a one-time link.
 *   Anyone holding the link (e.g. a clinic on their phone) signs in to Instagram; the account becomes a
 *   channel of the owner's workspace, and they are sent back to the app's returnTo URL with
 *   ?instagram=connected&handle=… (or ?instagram=error&message=…).
 */
export const connect = new Hono<AppEnv>();

const LINK_TTL_MS = 30 * 60 * 1000;
const GRANT_TTL_MS = 5 * 60 * 1000;

/** http(s) URL; plain http only for localhost (development). */
function appUrl(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError('Invalid return address.'); }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new AppError('The return address must use https.');
  return url;
}
const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · PostPilot</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f4f5f7;color:#16181d;margin:0;display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
main{background:#fff;border-radius:16px;box-shadow:0 8px 30px rgba(0,0,0,.08);padding:28px;max-width:420px;width:100%}h1{font-size:22px;margin:0 0 8px}p{color:#4b5160}
.btn{display:block;width:100%;box-sizing:border-box;text-align:center;border:0;border-radius:12px;padding:14px;font:600 16px system-ui;background:#2856f6;color:#fff;text-decoration:none;cursor:pointer;margin-top:12px}
.btn.ghost{background:#eef0f4;color:#16181d}@media(prefers-color-scheme:dark){body{background:#111318;color:#eef0f4}main{background:#1b1e25}p{color:#a9afbd}.btn.ghost{background:#2a2e38;color:#eef0f4}}</style></head>
<body><main>${body}</main></body></html>`;
}

// ---- App pairing (one click instead of copying an API key)
const pairQuery = z.object({
  name: z.string().trim().min(1).max(60),
  redirect_uri: z.string().min(1).max(500),
  state: z.string().min(8).max(200),
});
connect.get('/app', async (c) => {
  const q = pairQuery.parse(c.req.query());
  const redirect = appUrl(q.redirect_uri);
  const session = await optionalSession(c);
  const here = `/api/connect/app?${new URLSearchParams(q)}`;
  if (!session)
    return c.html(page('Sign in', `<h1>Connect ${escape(q.name)}</h1><p>Sign in to PostPilot first, then allow ${escape(q.name)} to schedule posts.</p>
<a class="btn" href="/api/auth/google/start?${new URLSearchParams({ next: here })}">Sign in with Google</a>`));
  // The Allow form posts back here and is checked by its Origin; with no-referrer the browser would send Origin: null.
  c.header('Referrer-Policy', 'same-origin');
  return c.html(page('Allow app', `<h1>Allow ${escape(q.name)}?</h1>
<p><strong>${escape(q.name)}</strong> at <strong>${escape(redirect.origin)}</strong> will be able to upload media and schedule or publish posts to your connected accounts as <strong>${escape(session.email)}</strong>. You can revoke it any time in Settings → External API access.</p>
<form method="post" action="/api/connect/app">
<input type="hidden" name="name" value="${escape(q.name)}"><input type="hidden" name="redirect_uri" value="${escape(q.redirect_uri)}">
<input type="hidden" name="state" value="${escape(q.state)}"><input type="hidden" name="csrf" value="${escape(session.csrf)}">
<button class="btn" type="submit">Allow</button></form>
<a class="btn ghost" href="${escape(new URL(`?${new URLSearchParams({ state: q.state, error: 'denied' })}`, redirect).toString())}">Cancel</a>`));
});
connect.post('/app', async (c) => {
  const form = await c.req.parseBody();
  const q = pairQuery.parse({ name: form.name, redirect_uri: form.redirect_uri, state: form.state });
  const redirect = appUrl(q.redirect_uri);
  const session = await optionalSession(c);
  if (!session) throw new AppError('Sign in to continue.', 401);
  if (c.req.header('Origin') !== c.env.APP_ORIGIN || form.csrf !== session.csrf)
    throw new AppError('Invalid request origin or CSRF token.', 403);
  const code = random();
  await c.env.DB.prepare('INSERT INTO key_grants(code_hash,user_id,name,redirect_uri,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(code), session.id, q.name, q.redirect_uri, Date.now() + GRANT_TTL_MS)
    .run();
  redirect.searchParams.set('code', code);
  redirect.searchParams.set('state', q.state);
  return c.redirect(redirect.toString());
});
// Server to server: the one-time code (and the same redirect_uri) for an API key.
connect.post('/app/token', async (c) => {
  const { code, redirect_uri } = z.object({ code: z.string().min(8).max(200), redirect_uri: z.string().max(500) }).parse(await c.req.json());
  const grant = await c.env.DB.prepare('DELETE FROM key_grants WHERE code_hash=? AND expires_at>? RETURNING user_id,name,redirect_uri')
    .bind(await hash(code), Date.now())
    .first<{ user_id: string; name: string; redirect_uri: string }>();
  if (!grant || grant.redirect_uri !== redirect_uri) throw new AppError('This connection code is invalid or expired. Connect again.', 400);
  const id = crypto.randomUUID(), token = `ppk_${random()}`;
  await c.env.DB.prepare('INSERT INTO api_keys(id,user_id,name,token_hash,prefix,created_at) VALUES(?,?,?,?,?,?)')
    .bind(id, grant.user_id, grant.name, await hash(token), token.slice(0, 12), now())
    .run();
  return c.json({ token, name: grant.name }, 201);
});

// ---- Instagram connect links
connect.post('/instagram', requireSessionOrApiKey, async (c) => {
  if (!c.env.INSTAGRAM_APP_ID || !c.env.INSTAGRAM_APP_SECRET) throw new AppError('Instagram is not configured in PostPilot.', 503);
  const { returnTo } = z.object({ returnTo: z.string().min(1).max(1000) }).parse(await c.req.json());
  appUrl(returnTo);
  const token = random();
  await c.env.DB.prepare('INSERT INTO connect_links(token_hash,user_id,kind,return_to,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(token), c.get('user').id, 'instagram', returnTo, Date.now() + LINK_TTL_MS)
    .run();
  return c.json({ url: `${c.env.APP_ORIGIN}/api/connect/instagram/${token}`, expiresAt: new Date(Date.now() + LINK_TTL_MS).toISOString() }, 201);
});
connect.get('/instagram/:token', async (c) => {
  const link = await c.env.DB.prepare("DELETE FROM connect_links WHERE token_hash=? AND kind='instagram' AND expires_at>? RETURNING user_id,return_to")
    .bind(await hash(c.req.param('token')), Date.now())
    .first<{ user_id: string; return_to: string }>();
  if (!link)
    return c.html(page('Link expired', '<h1>This link has expired</h1><p>Go back to the app and tap Connect Instagram again.</p>'), 410);
  const { state } = await startState(c, 'instagram-channel', link.user_id, link.return_to);
  return c.redirect(instagramAuthorizeUrl(c.env, state, true));
});

// ---- YouTube connect links: same as Instagram. Opening the link runs Google sign-in (pick the account or brand
// channel), the channel is added as an extra YouTube channel, and the person goes back to returnTo with
// ?youtube=connected&channel=<id>&title=… (or ?youtube=error&message=…).
connect.post('/youtube', requireSessionOrApiKey, async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID || !c.env.GOOGLE_CLIENT_SECRET) throw new AppError('YouTube is not configured in PostPilot.', 503);
  const { returnTo } = z.object({ returnTo: z.string().min(1).max(1000) }).parse(await c.req.json());
  appUrl(returnTo);
  const token = random();
  await c.env.DB.prepare('INSERT INTO connect_links(token_hash,user_id,kind,return_to,expires_at) VALUES(?,?,?,?,?)')
    .bind(await hash(token), c.get('user').id, 'youtube', returnTo, Date.now() + LINK_TTL_MS)
    .run();
  return c.json({ url: `${c.env.APP_ORIGIN}/api/connect/youtube/${token}`, expiresAt: new Date(Date.now() + LINK_TTL_MS).toISOString() }, 201);
});
connect.get('/youtube/:token', async (c) => {
  const link = await c.env.DB.prepare("DELETE FROM connect_links WHERE token_hash=? AND kind='youtube' AND expires_at>? RETURNING user_id,return_to")
    .bind(await hash(c.req.param('token')), Date.now())
    .first<{ user_id: string; return_to: string }>();
  if (!link)
    return c.html(page('Link expired', '<h1>This link has expired</h1><p>Go back to the app and tap Connect YouTube again.</p>'), 410);
  const { state } = await startState(c, 'youtube-channel', link.user_id, link.return_to);
  return c.redirect(googleAuthorizeUrl(c.env, state, true));
});

export async function cleanupConnect(env: Env) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM connect_links WHERE expires_at<?').bind(Date.now()),
    env.DB.prepare('DELETE FROM key_grants WHERE expires_at<?').bind(Date.now()),
  ]);
}
