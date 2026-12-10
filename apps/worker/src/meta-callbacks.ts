import { Hono } from 'hono';
import type { AppEnv, Env } from './env';
import { AppError } from './lib';

/**
 * Meta platform callbacks for Instagram Login (App Dashboard → Instagram → API setup with
 * Instagram login → Business login settings):
 *  - Deauthorize callback: someone removed PostPilot from their Instagram account.
 *  - Data deletion request: someone asked Meta to delete the data PostPilot holds about them.
 * Meta POSTs a form field `signed_request` = base64url(HMAC-SHA256 signature) + '.' + base64url(JSON),
 * signed with the Instagram app secret. Both callbacks remove that Instagram account's tokens and
 * profile from every workspace. Deletion is immediate, so the status page has nothing left to look up.
 */
export const metaCallbacks = new Hono<AppEnv>();

const fromBase64Url = (s: string) => {
  const b64 = s.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (ch) => ch.charCodeAt(0));
};

export async function parseSignedRequest(signedRequest: string, secret: string): Promise<{ user_id?: string | number }> {
  const [sig, body] = signedRequest.split('.', 2);
  if (!sig || !body) throw new AppError('Malformed signed_request.', 400);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('HMAC', key, fromBase64Url(sig), new TextEncoder().encode(body));
  if (!ok) throw new AppError('Invalid signed_request signature.', 400);
  const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(body)));
  if (payload.algorithm && String(payload.algorithm).toUpperCase() !== 'HMAC-SHA256')
    throw new AppError('Unsupported signed_request algorithm.', 400);
  return payload;
}

/** Remove one Instagram account (by Instagram user ID) from every workspace that connected it. */
export async function forgetInstagramAccount(env: Env, instagramUserId: string) {
  const channel = `instagram:${instagramUserId}`;
  const owners = await env.DB.prepare(
    "SELECT user_id FROM accounts WHERE platform='instagram' AND json_extract(data,'$.accountId')=?",
  )
    .bind(instagramUserId)
    .all<{ user_id: string }>();
  const statements = [
    env.DB.prepare('DELETE FROM credentials WHERE provider=?').bind(channel),
    env.DB.prepare('DELETE FROM accounts WHERE platform=?').bind(channel),
  ];
  for (const { user_id } of owners.results) {
    statements.push(
      env.DB.prepare("DELETE FROM credentials WHERE user_id=? AND provider='instagram'").bind(user_id),
      env.DB.prepare("DELETE FROM accounts WHERE user_id=? AND platform='instagram'").bind(user_id),
    );
  }
  await env.DB.batch(statements);
}

async function instagramUserFrom(c: { req: { parseBody: () => Promise<Record<string, unknown>> }; env: Env }) {
  if (!c.env.INSTAGRAM_APP_SECRET) throw new AppError('Instagram is not configured.', 503);
  const form = await c.req.parseBody();
  const signed = typeof form.signed_request === 'string' ? form.signed_request : '';
  if (!signed) throw new AppError('Missing signed_request.', 400);
  const payload = await parseSignedRequest(signed, c.env.INSTAGRAM_APP_SECRET);
  const id = String(payload.user_id ?? '');
  if (!/^\d{1,40}$/.test(id)) throw new AppError('signed_request has no user_id.', 400);
  return id;
}

metaCallbacks.post('/instagram/deauthorize', async (c) => {
  await forgetInstagramAccount(c.env, await instagramUserFrom(c));
  return c.json({ ok: true });
});

metaCallbacks.post('/instagram/data-deletion', async (c) => {
  const id = await instagramUserFrom(c);
  await forgetInstagramAccount(c.env, id);
  const code = crypto.randomUUID();
  return c.json({ url: `${c.env.APP_ORIGIN}/data-deletion?code=${code}`, confirmation_code: code });
});
