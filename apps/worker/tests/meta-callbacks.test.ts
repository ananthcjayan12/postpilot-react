import { env, applyD1Migrations } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { app } from '../src/index';
import type { Env } from '../src/env';

const e = env as unknown as Env & { TEST_MIGRATIONS: any };
const igEnv = { ...e, INSTAGRAM_APP_SECRET: 'ig-secret' } as Env;
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

async function signed(payload: unknown, secret = 'ig-secret') {
  const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return `${b64url(sig)}.${body}`;
}

async function post(path: string, signedRequest: string) {
  const form = new FormData();
  form.set('signed_request', signedRequest);
  return app.fetch(new Request(`${e.APP_ORIGIN}${path}`, { method: 'POST', body: form }), igEnv, {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext);
}

async function count(sql: string, ...args: unknown[]) {
  return (await e.DB.prepare(sql).bind(...args).first<{ n: number }>())!.n;
}

beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
});

beforeEach(async () => {
  for (const t of ['credentials', 'accounts', 'sessions', 'users']) await e.DB.prepare(`DELETE FROM ${t}`).run();
  for (const u of ['clinic-a', 'clinic-b'])
    await e.DB.prepare('INSERT INTO users VALUES(?,?,?,?)').bind(u, `${u}@example.com`, u, 'now').run();
  const rows: [string, string, string][] = [
    ['clinic-a', 'instagram', '111'],
    ['clinic-a', 'instagram:222', '222'],
    ['clinic-b', 'instagram:111', '111'],
    ['clinic-b', 'instagram', '333'],
  ];
  for (const [u, p, id] of rows) {
    await e.DB.prepare('INSERT INTO credentials(user_id,provider,envelope) VALUES(?,?,?)').bind(u, p, 'sealed').run();
    await e.DB.prepare('INSERT INTO accounts VALUES(?,?,?)').bind(u, p, JSON.stringify({ accountId: id })).run();
  }
});

describe('Meta Instagram callbacks', () => {
  it('data deletion removes that Instagram account everywhere and returns a confirmation code', async () => {
    const res = await post('/api/meta/instagram/data-deletion', await signed({ algorithm: 'HMAC-SHA256', user_id: '111' }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { url: string; confirmation_code: string };
    expect(json.confirmation_code).toMatch(/^[0-9a-f-]{36}$/);
    expect(json.url).toBe(`${e.APP_ORIGIN}/data-deletion?code=${json.confirmation_code}`);
    expect(await count("SELECT COUNT(*) n FROM accounts WHERE json_extract(data,'$.accountId')='111'")).toBe(0);
    expect(await count("SELECT COUNT(*) n FROM credentials WHERE provider IN ('instagram:111') OR (user_id='clinic-a' AND provider='instagram')")).toBe(0);
    // Other accounts are untouched.
    expect(await count('SELECT COUNT(*) n FROM accounts')).toBe(2);
    expect(await count('SELECT COUNT(*) n FROM credentials')).toBe(2);
  });

  it('deauthorize removes the account', async () => {
    const res = await post('/api/meta/instagram/deauthorize', await signed({ user_id: 222 }));
    expect(res.status).toBe(200);
    expect(await count("SELECT COUNT(*) n FROM accounts WHERE platform='instagram:222'")).toBe(0);
    expect(await count('SELECT COUNT(*) n FROM accounts')).toBe(3);
  });

  it('rejects a request signed with the wrong secret', async () => {
    const res = await post('/api/meta/instagram/data-deletion', await signed({ user_id: '111' }, 'wrong'));
    expect(res.status).toBe(400);
    expect(await count('SELECT COUNT(*) n FROM accounts')).toBe(4);
  });
});
