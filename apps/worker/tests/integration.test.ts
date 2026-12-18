import { defaultSettings } from '@postpilot/shared';
import {
  env,
  applyD1Migrations,
  createExecutionContext,
  waitOnExecutionContext,
  introspectWorkflowInstance,
} from 'cloudflare:test';
import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { app } from '../src/index';
import { uploadVideo } from '../src/gemini';
import { hash, seal, unseal, signMedia, validMediaSignature, now, saveCredential } from '../src/lib';
import { ownerAllowed } from '../src/auth';
import { dispatch } from '../src/posts';
import { syncInstagramStats, nextFetchAt, REEL_METRICS, CORE_METRICS, ACCOUNT_METRICS } from '../src/stats';
import { nextQuotaReset, pacificDay, QUOTA_WAIT, spendYouTubeUnits } from '../src/youtube';
import { confirmedOffset, youtubeChunk, publishFacebook, publishInstagram, createInstagram, isSubrequestLimit, YOUTUBE_CHUNK_BYTES } from '../src/publish';
import type { Env, PostRow, MediaRow } from '../src/env';
const e = env as unknown as Env & { TEST_MIGRATIONS: any };
const token = 'test-owner-session',
  csrf = 'test-csrf';
const user = 'owner-sub';
let pending: { url: string; method: string; result: unknown; status: number }[] = [];
/** Provider requests the code made, with their bodies, for tests that check what was sent. */
let sent: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
function mockProvider(url: string, result: unknown, method = 'GET', status = 200) {
  pending.push({ url, result, method, status });
}
beforeAll(async () => {
  await applyD1Migrations(e.DB, e.TEST_MIGRATIONS);
});
beforeEach(async () => {
  for (const table of [
    'youtube_usage',
    'app_config',
    'yt_stats',
    'yt_channel_days',
    'ig_media',
    'ig_media_snapshots',
    'ig_account_days',
    'ig_stats_state',
    'companion_jobs',
    'companion_pairs',
    'companion_devices',
    'attempts',
    'runs',
    'targets',
    'posts',
    'uploads',
    'media',
    'credentials',
    'accounts',
    'settings',
    'oauth_states',
    'connect_links',
    'key_grants',
    'api_keys',
    'sessions',
    'users',
  ])
    await e.DB.prepare(`DELETE FROM ${table}`).run();
  await e.DB.prepare('INSERT INTO users VALUES(?,?,?,?)')
    .bind(user, 'owner@example.com', 'Owner', now())
    .run();
  await e.DB.prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .bind(await hash(token), user, csrf, Date.now() + 3600000)
    .run();
  pending = [];
  sent = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
    const url = typeof input === 'string' ? input : input.url || String(input);
    const method = init?.method || 'GET';
    sent.push({ url, method, headers: { ...(init?.headers ?? {}) }, body: init?.body });
    const i = pending.findIndex((x) => x.url === url && x.method === method);
    if (i < 0) throw new Error(`Unexpected provider request: ${new URL(url).origin} ${method}`);
    const [match] = pending.splice(i, 1);
    return new Response(JSON.stringify(match.result), {
      status: match.status,
      headers: { 'Content-Type': 'application/json' },
    });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(pending).toHaveLength(0);
});
async function call(
  path: string,
  method = 'GET',
  body?: unknown,
  authenticated = true,
  extra: Record<string, string> = {},
) {
  const ctx = createExecutionContext();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: e.APP_ORIGIN,
    ...(authenticated ? { Cookie: `pp_session=${token}`, 'X-CSRF-Token': csrf } : {}),
    ...extra,
  };
  const response = await app.fetch(
    new Request(`${e.APP_ORIGIN}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}
async function seed(platform = 'youtube') {
  const id = crypto.randomUUID(),
    mid = crypto.randomUUID();
  await e.MEDIA.put(mid, new Uint8Array([1, 2, 3, 4]), { httpMetadata: { contentType: 'video/mp4' } });
  await e.DB.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?)')
    .bind(mid, user, mid, 'test.mp4', 'video/mp4', 4, now())
    .run();
  await e.DB.prepare(
    'INSERT INTO posts(id,user_id,media_id,title,caption,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
  )
    .bind(id, user, mid, 'Test', 'Caption', 'draft', now(), now())
    .run();
  await e.DB.prepare('INSERT INTO targets(post_id,platform) VALUES(?,?)').bind(id, platform).run();
  return {
    post: (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(id).first<PostRow>())!,
    media: (await e.DB.prepare('SELECT * FROM media WHERE id=?').bind(mid).first<MediaRow>())!,
  };
}
describe('session and API boundaries', () => {
  it('creates, uses, and revokes a bearer API key without a browser session', async () => {
    const created = await call('/api/keys', 'POST', { name: 'Other app' });
    expect(created.status).toBe(201);
    const { id, token: apiToken } = await created.json() as { id: string; token: string };
    expect(apiToken).toMatch(/^ppk_/);
    expect(JSON.stringify(await (await call('/api/keys')).json())).not.toContain(apiToken);
    const bearer = { Authorization: `Bearer ${apiToken}` };
    expect((await call('/api/accounts', 'GET', undefined, false, bearer)).status).toBe(200);
    expect((await call('/api/posts', 'GET', undefined, false, bearer)).status).toBe(200);
    const { media } = await seed();
    const draft = await call('/api/posts', 'POST', { title: 'External draft', mediaId: media.id, platforms: ['youtube'], action: 'draft' }, false, bearer);
    expect(draft.status).toBe(201);
    const postId = (await draft.json() as { id: string }).id;
    expect((await call(`/api/posts/${postId}`, 'GET', undefined, false, bearer)).status).toBe(200);
    expect((await call('/api/keys', 'GET', undefined, false, bearer)).status).toBe(401);
    expect((await call('/api/accounts', 'GET', undefined, false, { Authorization: 'Bearer ppk_invalid' })).status).toBe(401);
    expect((await call(`/api/keys/${id}`, 'DELETE')).status).toBe(200);
    expect((await call('/api/accounts', 'GET', undefined, false, bearer)).status).toBe(401);
  });
  it('transfers a video in bounded chunks with exact bytes and finalizes only the last chunk', async () => {
    const { media } = await seed();
    const chunkSize = 8 * 1024 ** 2;
    const data = new Uint8Array(chunkSize + 17);
    data.fill(5, 0, chunkSize); data.fill(9, chunkSize);
    await e.MEDIA.put(media.object_key, data);
    const chunks: { offset: string; command: string; size: number }[] = [];
    vi.mocked(fetch).mockImplementation(async (url: any, init: any) => {
      if (String(url).endsWith('/upload/v1beta/files')) return new Response('{}', { headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/session', 'X-Goog-Upload-Chunk-Granularity': '262144' } });
      expect(init.body).toBeInstanceOf(ArrayBuffer);
      const bytes = new Uint8Array(init.body);
      chunks.push({ offset: init.headers['X-Goog-Upload-Offset'], command: init.headers['X-Goog-Upload-Command'], size: bytes.length });
      expect(bytes.every((byte) => byte === (chunks.length === 1 ? 5 : 9))).toBe(true);
      return chunks.length === 1 ? new Response('') : Response.json({ file: { name: 'files/testvideo', state: 'ACTIVE' } });
    });
    expect((await uploadVideo(e, { ...media, size: data.length }, 'test-key')).name).toBe('files/testvideo');
    expect(chunks).toEqual([
      { offset: '0', command: 'upload', size: chunkSize },
      { offset: String(chunkSize), command: 'upload, finalize', size: 17 },
    ]);
  });
  it('preserves a redacted network failure instead of incorrectly calling it a timeout', async () => {
    const { media } = await seed();
    const key = 'test-key';
    const uploadUrl = 'https://generativelanguage.googleapis.com/upload/session?token=secret';
    vi.mocked(fetch).mockImplementation(async (url: any) => {
      if (String(url).endsWith('/upload/v1beta/files')) return new Response('{}', { headers: { 'X-Goog-Upload-URL': uploadUrl } });
      throw new TypeError(`Connection reset for ${uploadUrl} key ${key}`);
    });
    const error = await uploadVideo(e, media, key).catch((error) => error);
    expect(error.message).toContain('connection failed at byte 0 of 4');
    expect(error.message).toContain('Connection reset');
    expect(error.message).not.toContain(key);
    expect(error.message).not.toContain('token=secret');
    expect(error.message).not.toContain('timed out');
  });
  it('defaults legacy people preferences and persists validated thumbnail people settings', async () => {
    const preferences = { youtube: true, instagram: false, facebook: false, notify: true, confirm: true };
    await e.DB.prepare('INSERT INTO settings VALUES(?,?)').bind(user, JSON.stringify(preferences)).run();
    expect((await (await call('/api/settings')).json() as any).thumbnailPeople).toBe('auto');
    for (const thumbnailPeople of ['indian', 'western', 'african', 'chinese', 'diverse', 'none']) {
      expect((await call('/api/settings', 'PUT', { ...preferences, thumbnailPeople })).status).toBe(200);
      expect((await (await call('/api/settings')).json() as any).thumbnailPeople).toBe(thumbnailPeople);
    }
    expect((await call('/api/settings', 'PUT', { ...preferences, thumbnailPeople: 'invalid' })).status).toBe(400);
    expect((await (await call('/api/settings')).json() as any).thumbnailPeople).toBe('none');
  });
  it('encrypts the Gemini key, preserves it on ordinary saves, and removes it explicitly', async () => {
    const preferences = { youtube: true, instagram: false, facebook: false, notify: true, confirm: true, schedulerEnabled: true };
    const key = 'test-gemini-secret-key';
    const saved = await call('/api/settings', 'PUT', { ...preferences, geminiApiKey: key });
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toContain(key);
    const row: any = await e.DB.prepare("SELECT envelope FROM credentials WHERE user_id=? AND provider='gemini'").bind(user).first();
    expect(row.envelope).not.toContain(key);
    expect((await unseal(e, row.envelope, `${user}:gemini`)).apiKey).toBe(key);
    await call('/api/settings', 'PUT', preferences);
    expect((await (await call('/api/settings')).json() as any).geminiConfigured).toBe(true);
    const settings: any = await e.DB.prepare('SELECT data FROM settings WHERE user_id=?').bind(user).first();
    expect(settings.data).not.toContain(key);
    await call('/api/settings', 'PUT', { ...preferences, geminiApiKey: null });
    expect((await (await call('/api/settings')).json() as any).geminiConfigured).toBe(false);
  });
  it('requires a saved key and rejects media not owned by the caller', async () => {
    const { media } = await seed();
    expect((await call('/api/ai/suggest', 'POST', { mediaId: media.id })).status).toBe(400);
    expect((await call('/api/ai/suggest', 'POST', { mediaId: crypto.randomUUID() })).status).toBe(400);
    expect((await call('/api/ai/suggest', 'POST', { mediaId: media.id }, false)).status).toBe(401);
  });
  it('uploads video, polls processing, generates validated suggestions and deletes the temporary file', async () => {
    const { media } = await seed();
    await saveCredential(e, user, 'gemini', { apiKey: 'test-gemini-secret' });
    const suggestions = { titles: ['One', 'Two', 'Three', 'Four', 'Five'], description: 'Video description' };
    const calls: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input: any, init: any) => {
      const url = String(input); calls.push(`${init?.method || 'GET'} ${url}`);
      if (url.endsWith('/upload/v1beta/files')) return new Response('{}', { headers: { 'X-Goog-Upload-URL': 'https://generativelanguage.googleapis.com/upload/session' } });
      if (url.endsWith('/upload/session')) {
        const headers = new Headers(init.headers);
        expect(headers.get('Content-Length')).toBe(String(media.size));
        expect(headers.get('Content-Type')).toBe('video/mp4');
        expect(headers.get('x-goog-api-key')).toBe('test-gemini-secret');
        expect(new Uint8Array(await new Response(init.body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
        return Response.json({ file: { name: 'files/testvideo', state: 'PROCESSING' } });
      }
      if (init?.method === 'DELETE') return Response.json({});
      if (url.endsWith('/files/testvideo')) return Response.json({ name: 'files/testvideo', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/testvideo', mimeType: 'video/mp4' });
      expect(JSON.parse(init.body).contents[0].parts[0].fileData.mimeType).toBe('video/mp4');
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(suggestions) }] } }] });
    });
    const response = await call('/api/ai/suggest', 'POST', { mediaId: media.id });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(suggestions);
    expect(calls.at(-1)).toBe('DELETE https://generativelanguage.googleapis.com/v1beta/files/testvideo');
  });
  it('validates Shorts dimensions and duration and retains the selected format', async () => {
    const { media } = await seed();
    const input = { title: 'Portrait clip', mediaId: media.id, platforms: ['youtube'], action: 'draft', youtubeFormat: 'short' };
    for (const videoMetadata of [undefined, { width: 1920, height: 1080, duration: 30 }, { width: 1080, height: 1920, duration: 180.1 }]) {
      expect((await call('/api/posts', 'POST', { ...input, videoMetadata })).status).toBe(400);
    }
    for (const width of [1080, 1920]) {
      const response = await call('/api/posts', 'POST', { ...input, videoMetadata: { width, height: 1920, duration: 180 } });
      expect(response.status).toBe(201);
      expect((await response.json() as any).youtubeFormat).toBe('short');
    }
  });
  it('saves Instagram image carousels and rejects incompatible targets or unowned slides', async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    for (const id of [first, second]) await e.DB.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?)').bind(id, user, id, `${id}.jpg`, 'image/jpeg', 4, now()).run();
    const input = { title: 'Photo set', mediaId: first, carouselMediaIds: [second], platforms: ['instagram'], action: 'draft' };
    const created = await call('/api/posts', 'POST', input);
    expect(created.status).toBe(201);
    const post: any = await created.json();
    expect(post.carouselMediaIds).toEqual([second]);
    expect(((await call('/api/posts')).json() as Promise<any[]>).then((posts) => posts[0].carouselMediaIds)).resolves.toEqual([second]);
    expect((await call('/api/posts', 'POST', { ...input, platforms: ['instagram', 'facebook'] })).status).toBe(400);
    expect((await call('/api/posts', 'POST', { ...input, carouselMediaIds: [first] })).status).toBe(400);
    expect((await call('/api/posts', 'POST', { ...input, carouselMediaIds: [crypto.randomUUID()] })).status).toBe(400);
    expect((await call('/api/posts', 'POST', { ...input, platforms: ['youtube'], carouselMediaIds: [] })).status).toBe(400);
    expect((await call(`/api/media/${second}`, 'DELETE')).status).toBe(409);
  });
  it('round-trips thumbnail writing through draft creation, edits, legacy saves, and clearing', async () => {
    const { media } = await seed();
    const input = { title: 'Thumbnail draft', mediaId: media.id, platforms: ['youtube'], action: 'draft' };
    const created = await call('/api/posts', 'POST', { ...input, thumbnailText: 'A new discovery', thumbnailIdeas: 'Warm lighting' });
    expect(created.status).toBe(201);
    const post: any = await created.json();
    expect(post.thumbnailText).toBe('A new discovery');
    expect(post.thumbnailIdeas).toBe('Warm lighting');
    const reopened = async () => ((await (await call('/api/posts')).json()) as any[]).find((item) => item.id === post.id);
    expect((await reopened()).thumbnailText).toBe('A new discovery');
    expect((await call(`/api/posts/${post.id}`, 'PUT', { ...input, thumbnailText: 'Updated headline', thumbnailIdeas: 'Blue backdrop' })).status).toBe(200);
    expect((await reopened()).thumbnailIdeas).toBe('Blue backdrop');
    await call(`/api/posts/${post.id}`, 'PUT', input);
    expect((await reopened()).thumbnailText).toBe('Updated headline');
    expect((await call(`/api/posts/${post.id}`, 'PUT', { ...input, thumbnailText: 'x'.repeat(101) })).status).toBe(400);
    await call(`/api/posts/${post.id}`, 'PUT', { ...input, thumbnailText: '', thumbnailIdeas: '' });
    expect(await reopened()).toMatchObject({ thumbnailText: '', thumbnailIdeas: '' });
  });
  it.each([
    ['gemini-3-pro-image', '1K'], ['gemini-3-pro-image', '2K'],
    ['gemini-3-pro-image', '4K'], ['gemini-3.1-flash-lite-image', '1K'],
  ])('saves and routes %s thumbnails at %s', async (model, resolution) => {
    await saveCredential(e, user, 'gemini', { apiKey: 'test-gemini-key' });
    const preferences = { ...defaultSettings, aiRoutes: { ...defaultSettings.aiRoutes, thumbnail: `gemini:${model}`, thumbnailResolution: resolution } };
    expect((await call('/api/settings', 'PUT', preferences)).status).toBe(200);
    expect((await (await call('/api/settings')).json() as any).aiRoutes.thumbnail).toBe(`gemini:${model}`);
    mockProvider('https://generativelanguage.googleapis.com/v1beta/interactions', { steps: [
      { type: 'thought', content: [{ type: 'image', data: 'AQ==', mime_type: 'image/png' }] },
      { type: 'model_output', content: [{ type: 'image', data: 'AQIDBA==', mime_type: 'image/png' }] },
    ] }, 'POST');
    const response = await call('/api/ai/thumbnail', 'POST', { title: 'Test video', thumbnailText: 'Exact headline', orientation: 'vertical' });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ model, resolution, size: 4 });
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/interactions'))!;
    const body = JSON.parse(request[1]!.body as string);
    expect(body.model).toBe(model);
    expect(body.response_format.aspect_ratio).toBe('9:16');
    expect(body.response_format.image_size).toBe(model === 'gemini-3-pro-image' ? resolution : undefined);
  });
  it.each(['2K', '4K'])('rejects unsupported Lite resolution %s when saving and generating', async (resolution) => {
    const preferences = { ...defaultSettings, aiRoutes: { ...defaultSettings.aiRoutes, thumbnail: 'gemini:gemini-3.1-flash-lite-image', thumbnailResolution: resolution } };
    expect((await call('/api/settings', 'PUT', preferences)).status).toBe(400);
    await saveCredential(e, user, 'gemini', { apiKey: 'test-gemini-key' });
    await e.DB.prepare('INSERT INTO settings VALUES(?,?)').bind(user, JSON.stringify(preferences)).run();
    expect((await call('/api/ai/thumbnail', 'POST', { title: 'Test', thumbnailText: 'Headline' })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each(['gemini', 'openai'])('preserves the exact Malayalam headline for %s', async (provider) => {
    await saveCredential(e, user, provider, { apiKey: 'test-image-key' });
    await e.DB.prepare('INSERT INTO settings VALUES(?,?)').bind(user, JSON.stringify({ ...defaultSettings, aiRoutes: { ...defaultSettings.aiRoutes, thumbnail: provider === 'gemini' ? 'gemini:gemini-3-pro-image' : 'openai:gpt-image-2.5-flare' } })).run();
    const headline = '  പല്ലിൽ കമ്പിയിടാമോ? “Braces” — ഏത് പ്രായത്തിലും!  ';
    const url = provider === 'gemini' ? 'https://generativelanguage.googleapis.com/v1beta/interactions' : 'https://api.openai.com/v1/images/generations';
    mockProvider(url, provider === 'gemini' ? { steps: [{ type: 'model_output', content: [{ type: 'image', data: 'AQIDBA==', mime_type: 'image/png' }] }] } : { data: [{ b64_json: 'AQIDBA==' }] }, 'POST');
    const response = await call('/api/ai/thumbnail', 'POST', { title: 'Different video title', thumbnailText: headline });
    expect(response.status).toBe(201);
    expect((await response.json() as any).thumbnailText).toBe(headline);
    const request = vi.mocked(fetch).mock.calls.find(([input]) => String(input) === url)!;
    const body = JSON.parse(request[1]!.body as string);
    const prompt = provider === 'gemini' ? body.input.find((part: any) => part.type === 'text').text : body.prompt;
    expect(prompt).toContain(JSON.stringify(headline));
    expect(prompt).toContain('Copy it verbatim');
    expect(prompt).toContain('Malayalam-capable typeface');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects an oversized generated headline instead of truncating Malayalam', async () => {
    await saveCredential(e, user, 'gemini', { apiKey: 'test-image-key' });
    mockProvider('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', { candidates: [{ content: { parts: [{ text: 'മലയാളം '.repeat(20) }] } }] }, 'POST');
    const response = await call('/api/ai/thumbnail-copy', 'POST', { title: 'Test' });
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('shorter headline');
  });
  it('passes image ideas and regeneration comments to thumbnail generation', async () => {
    await saveCredential(e, user, 'gemini', { apiKey: 'test-gemini-key' });
    mockProvider('https://generativelanguage.googleapis.com/v1beta/interactions', { steps: [{ type: 'model_output', content: [{ type: 'image', data: 'AQIDBA==', mime_type: 'image/png' }] }] }, 'POST');
    const response = await call('/api/ai/thumbnail', 'POST', { title: 'Test video', thumbnailText: 'Exact headline', imageIdeas: 'Warm lighting', regenerationFeedback: 'More room around the headline' });
    expect(response.status).toBe(201);
    const request = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes('/interactions'))!;
    const body = JSON.parse(request[1]!.body as string);
    const prompt = body.input.find((part: any) => part.type === 'text').text;
    expect(prompt).toContain('Warm lighting');
    expect(prompt).toContain('More room around the headline');
    expect((await response.json() as any).thumbnailText).toBe('Exact headline');
  });
  it('updates a resumed draft without creating a duplicate post', async () => {
    const { post, media } = await seed();
    const response = await call('/api/posts/' + post.id, 'PUT', {
      title: 'Resumed project',
      caption: 'Updated description',
      mediaId: media.id,
      platforms: ['youtube', 'instagram'],
      action: 'draft',
      youtubeFormat: 'short',
      videoMetadata: { width: 1080, height: 1920, duration: 30 },
    });
    expect(response.status).toBe(200);
    const body: any = await response.json();
    expect(body.title).toBe('Resumed project');
    expect(body.platforms.sort()).toEqual(['instagram', 'youtube']);
    expect(body.youtubeFormat).toBe('short');
    expect((await e.DB.prepare('SELECT COUNT(*) AS count FROM posts').first<any>()).count).toBe(1);
  });
  it('reports Google upload rejection details without exposing credentials or session URLs', async () => {
    const { media } = await seed();
    const apiKey = 'test-gemini-secret';
    const uploadUrl = 'https://generativelanguage.googleapis.com/upload/session?upload_id=secret';
    await saveCredential(e, user, 'gemini', { apiKey });
    vi.mocked(fetch).mockImplementation(async () => {
      if (vi.mocked(fetch).mock.calls.length === 1) return new Response('{}', { headers: { 'X-Goog-Upload-URL': uploadUrl } });
      // Reject before consuming the body, as an upstream server can do.
      return Response.json({ error: { message: `Invalid upload length for ${uploadUrl} with ${apiKey}` } }, { status: 400 });
    });
    const response = await call('/api/ai/suggest', 'POST', { mediaId: media.id });
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(body).toContain('video transfer failed (HTTP 400)');
    expect(body).toContain('Invalid upload length');
    expect(body).not.toContain(apiKey);
    expect(body).not.toContain('upload_id=secret');
  });
  it('denies unauthenticated access with JSON, not SPA HTML', async () => {
    const response = await call('/api/posts', 'GET', undefined, false);
    expect(response.status).toBe(401);
    expect(response.headers.get('Content-Type')).toContain('application/json');
  });
  it('enforces owner allowlist and CSRF', async () => {
    expect(ownerAllowed('owner@example.com', 'attacker@example.com')).toBe(false);
    expect((await call('/api/settings', 'PUT', {}, true, { 'X-CSRF-Token': 'wrong' })).status).toBe(403);
    expect((await call('/api/settings', 'PUT', {}, true, { Origin: 'https://evil.example' })).status).toBe(
      403,
    );
  });
  it('revokes a session on logout', async () => {
    expect((await call('/api/auth/session')).status).toBe(200);
    expect((await call('/api/auth/logout', 'POST')).status).toBe(200);
    expect((await call('/api/auth/session')).status).toBe(401);
  });
  it('rejects OAuth state replay', async () => {
    const state = 'single-use';
    await e.DB.prepare('INSERT INTO oauth_states(id,kind,user_id,nonce,verifier,expires_at) VALUES(?,?,?,?,?,?)')
      .bind(await hash(state), 'google', user, 'nonce', 'verifier', Date.now() + 60000)
      .run();
    const headers = { Cookie: `pp_session=${token}; pp_state_google=${state}` };
    await call(`/api/oauth/google/callback?state=${state}`, 'GET', undefined, true, headers);
    expect(await e.DB.prepare('SELECT id FROM oauth_states').first()).toBeNull();
    const response = await call(`/api/oauth/google/callback?state=${state}`, 'GET', undefined, true, headers);
    expect(response.headers.get('Location')).toContain('already%20used');
  });
  it('returns JSON for unknown authenticated API routes', async () => {
    expect((await call('/api/no-such-route')).status).toBe(404);
  });
});
describe('encryption and media', () => {
  it('binds ciphertext to its owner and rejects tampering', async () => {
    const encrypted = await seal(e, { token: 'secret' }, 'owner:google');
    expect(encrypted).not.toContain('secret');
    expect(await unseal(e, encrypted, 'owner:google')).toEqual({ token: 'secret' });
    await expect(unseal(e, encrypted, 'other:google')).rejects.toThrow();
  });
  it('rejects expired and modified delivery signatures', async () => {
    const expires = Date.now() + 10000,
      signature = await signMedia(e, 'asset', expires);
    expect(await validMediaSignature(e, 'asset', expires, signature)).toBe(true);
    expect(await validMediaSignature(e, 'other', expires, signature)).toBe(false);
    expect(await validMediaSignature(e, 'asset', Date.now() - 1, signature)).toBe(false);
  });
  it('serves byte ranges and blocks unsigned media', async () => {
    const { media } = await seed();
    const r = await call(`/media-files/${media.id}`, 'GET', undefined, true, { Range: 'bytes=1-2' });
    expect(r.status).toBe(206);
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([2, 3]);
    expect((await call(`/media-delivery/${media.id}`, 'GET', undefined, false)).status).toBe(403);
  });
  it('enforces media ownership', async () => {
    const { media } = await seed();
    await e.DB.prepare('INSERT INTO users VALUES(?,?,?,?)')
      .bind('other', 'other@example.com', 'Other', now())
      .run();
    await e.DB.prepare('UPDATE media SET user_id=? WHERE id=?').bind('other', media.id).run();
    expect((await call(`/api/media/${media.id}`)).status).toBe(404);
  });
  it('verifies completion and makes replay safe', async () => {
    const started = await call('/api/media/uploads', 'POST', {
      name: 'test.mp4',
      type: 'video/mp4',
      size: 4,
    });
    expect(started.status).toBe(201);
    const upload: any = await started.json();
    const ctx = createExecutionContext();
    const part = await app.fetch(
      new Request(`${e.APP_ORIGIN}/api/media/uploads/${upload.id}/parts/1`, {
        method: 'PUT',
        headers: { Cookie: `pp_session=${token}`, Origin: e.APP_ORIGIN, 'X-CSRF-Token': csrf },
        body: new Uint8Array([1, 2, 3, 4]),
      }),
      e,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(part.status).toBe(200);
    const uploaded: any = await part.json();
    const completed = await call(`/api/media/uploads/${upload.id}/complete`, 'POST', { parts: [uploaded] });
    expect(completed.status).toBe(201);
    expect(
      (await call(`/api/media/uploads/${upload.id}/complete`, 'POST', { parts: [uploaded] })).status,
    ).toBe(200);
    expect((await e.DB.prepare('SELECT COUNT(*) AS n FROM media').first<{ n: number }>())?.n).toBe(1);
  });
  it('rejects a size mismatch before registering media', async () => {
    const r: any = await (
      await call('/api/media/uploads', 'POST', { name: 'x.mp4', type: 'video/mp4', size: 4 })
    ).json();
    const u: any = await e.DB.prepare('SELECT * FROM uploads WHERE id=?').bind(r.id).first();
    await e.MEDIA.put(u.object_key, new Uint8Array([1]), { httpMetadata: { contentType: 'video/mp4' } });
    expect(
      (await call(`/api/media/uploads/${r.id}/complete`, 'POST', { parts: [{ partNumber: 1, etag: 'x' }] }))
        .status,
    ).toBe(400);
    expect(await e.DB.prepare('SELECT id FROM media WHERE id=?').bind(r.id).first()).toBeNull();
  });
});
describe('durable publishing boundaries', () => {
  it('creates Instagram carousel items in order and resumes without recreating them', async () => {
    const { post, media } = await seed('instagram');
    const second = crypto.randomUUID();
    await e.DB.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?)').bind(second, user, second, 'second.jpg', 'image/jpeg', 4, now()).run();
    await e.DB.prepare('UPDATE media SET mime=? WHERE id=?').bind('image/jpeg', media.id).run();
    await e.DB.prepare('UPDATE posts SET carousel_media_ids=? WHERE id=?').bind(JSON.stringify([second]), post.id).run();
    await saveCredential(e, user, 'instagram', { accessToken: 'test', userId: 'ig', expiryDate: Date.now() + 3600000 });
    const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
    const firstImage = { ...media, mime: 'image/jpeg' };
    for (const id of ['child1', 'child2', 'parent']) mockProvider('https://graph.instagram.com/v25.0/ig/media', { id }, 'POST');
    const publicEnv = { ...e, APP_ORIGIN: 'https://postpilot.example' } as Env;
    await createInstagram(publicEnv, current, firstImage);
    await createInstagram(publicEnv, current, firstImage);
    const target: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(JSON.parse(target.data)).toEqual({ children: ['child1', 'child2'], container: 'parent' });
  });
  it('concurrent schedule dispatch claims a due post once', async () => {
    const { post } = await seed();
    await e.DB.prepare("UPDATE posts SET status='scheduled',scheduled_for=? WHERE id=?")
      .bind(new Date(Date.now() - 1000).toISOString(), post.id)
      .run();
    const ids = new Set<string>();
    const fake = {
      ...e,
      PUBLISH: {
        createBatch: async (items: any[]) => {
          items.forEach((i) => ids.add(i.id));
          return [];
        },
        get: async () => ({ status: async () => ({ status: 'running' }) }),
      },
    } as unknown as Env;
    await Promise.all([dispatch(fake), dispatch(fake)]);
    expect(ids.size).toBe(1);
    expect(
      (await e.DB.prepare('SELECT COUNT(*) AS n FROM runs WHERE post_id=?').bind(post.id).first<any>()).n,
    ).toBe(1);
    expect(
      (await e.DB.prepare('SELECT attempts FROM posts WHERE id=?').bind(post.id).first<any>()).attempts,
    ).toBe(1);
  });
  it('honors the scheduler pause setting', async () => {
    const { post } = await seed();
    await e.DB.prepare("UPDATE posts SET status='scheduled',scheduled_for=? WHERE id=?")
      .bind(new Date(Date.now() - 1000).toISOString(), post.id)
      .run();
    await e.DB.prepare('INSERT INTO settings VALUES(?,?)')
      .bind(user, JSON.stringify({ schedulerEnabled: false }))
      .run();
    const createBatch = vi.fn(async () => []);
    await dispatch({ ...e, PUBLISH: { createBatch } } as unknown as Env);
    expect(createBatch).not.toHaveBeenCalled();
  });
  it('blocks retry until uncertain outcomes are explicitly resolved', async () => {
    const { post } = await seed('facebook');
    await e.DB.prepare("UPDATE targets SET status='review' WHERE post_id=?").bind(post.id).run();
    await e.DB.prepare("UPDATE posts SET status='failed' WHERE id=?").bind(post.id).run();
    expect((await call(`/api/posts/${post.id}/retry`, 'POST')).status).toBe(409);
    expect(
      (
        await call(`/api/posts/${post.id}/targets/facebook/resolve`, 'POST', {
          outcome: 'published',
          remoteId: 'remote-post',
          confirmation: 'I checked the provider account',
        })
      ).status,
    ).toBe(200);
    expect(
      (await e.DB.prepare('SELECT status FROM posts WHERE id=?').bind(post.id).first<any>()).status,
    ).toBe('published');
  });
  it('recovers undispatched jobs and uses a stable workflow ID', async () => {
    const { post } = await seed();
    const id = crypto.randomUUID();
    await e.DB.prepare('INSERT INTO runs(id,post_id,created_at) VALUES(?,?,?)')
      .bind(id, post.id, now())
      .run();
    const createBatch = vi.fn(async () => []);
    const fake = {
      ...e,
      PUBLISH: { createBatch, get: async () => ({ status: async () => ({ status: 'running' }) }) },
    } as unknown as Env;
    await dispatch(fake);
    await dispatch(fake);
    expect(createBatch).toHaveBeenCalledTimes(1);
    expect(createBatch.mock.calls[0][0][0].id).toBe(id);
  });
  it('reconciles a completed YouTube upload after a lost response', async () => {
    const { post, media } = await seed();
    await saveCredential(e, user, 'google', { accessToken: 'test', expiryDate: Date.now() + 3600000 });
    await e.DB.prepare("UPDATE targets SET status='uploading',data=? WHERE post_id=?")
      .bind(
        JSON.stringify({
          youtubeFormat: 'short',
          session: await seal(
            e,
            'https://www.googleapis.com/upload/resume-test',
            `${post.id}:youtube-session`,
          ),
        }),
        post.id,
      )
      .run();
    mockProvider('https://www.googleapis.com/upload/resume-test', { id: 'video123' }, 'PUT');
    expect(await youtubeChunk(e, post, media)).toBe(true);
    const row: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(row.status).toBe('success');
    expect(JSON.parse(row.data).id).toBe('video123');
    expect(JSON.parse(row.data).youtubeFormat).toBe('short');
    expect(JSON.parse(row.data).url).toBe('https://www.youtube.com/shorts/video123');
    expect(await youtubeChunk(e, post, media)).toBe(true);
  });
  it('starts a fresh YouTube session when the old one expired instead of needing review', async () => {
    const { post, media } = await seed();
    await saveCredential(e, user, 'google', { accessToken: 'test', expiryDate: Date.now() + 3600000 });
    await e.DB.prepare("UPDATE targets SET status='uploading',data=? WHERE post_id=?")
      .bind(
        JSON.stringify({
          youtubeFormat: 'short',
          session: await seal(e, 'https://www.googleapis.com/upload/expired', `${post.id}:youtube-session`),
        }),
        post.id,
      )
      .run();
    mockProvider('https://www.googleapis.com/upload/expired', { error: { message: 'gone' } }, 'PUT', 404);
    expect(await youtubeChunk(e, post, media)).toBe(false);
    const row: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(row.status).toBe('uploading');
    expect(JSON.parse(row.data)).toEqual({ youtubeFormat: 'short', restarts: 1 });
  });
  it('surfaces the provider reason when YouTube rejects a chunk', async () => {
    const { post, media } = await seed();
    await saveCredential(e, user, 'google', { accessToken: 'test', expiryDate: Date.now() + 3600000 });
    await e.DB.prepare("UPDATE targets SET status='uploading',data=? WHERE post_id=?")
      .bind(
        JSON.stringify({ session: await seal(e, 'https://www.googleapis.com/upload/quota', `${post.id}:youtube-session`) }),
        post.id,
      )
      .run();
    mockProvider(
      'https://www.googleapis.com/upload/quota',
      { error: { message: 'Daily upload limit reached.', errors: [{ reason: 'uploadLimitExceeded' }] } },
      'PUT',
      403,
    );
    await expect(youtubeChunk(e, post, media)).rejects.toThrow('uploadLimitExceeded - Daily upload limit reached.');
  });
  it('lets Retry resume a YouTube upload that was marked for review, keeping its session', async () => {
    const { post } = await seed('youtube');
    await e.DB.prepare("UPDATE targets SET status='review',data=? WHERE post_id=?")
      .bind(JSON.stringify({ session: 'sealed-session', youtubeFormat: 'video' }), post.id)
      .run();
    await e.DB.prepare("UPDATE posts SET status='failed' WHERE id=?").bind(post.id).run();
    const createBatch = vi.fn(async () => []);
    const ctx = createExecutionContext();
    const response = await app.fetch(
      new Request(`${e.APP_ORIGIN}/api/posts/${post.id}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: e.APP_ORIGIN, Cookie: `pp_session=${token}`, 'X-CSRF-Token': csrf },
      }),
      { ...e, PUBLISH: { createBatch, get: async () => ({ status: async () => ({ status: 'running' }) }) } } as unknown as Env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
    const row: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(row.status).toBe('pending');
    expect(JSON.parse(row.data).session).toBe('sealed-session');
  });
  it('automatically resumes a YouTube upload interrupted by a stopped workflow', async () => {
    const { post } = await seed('youtube');
    await e.DB.prepare("UPDATE targets SET status='uploading',data=? WHERE post_id=?")
      .bind(JSON.stringify({ session: 'sealed-session' }), post.id)
      .run();
    await e.DB.prepare("UPDATE posts SET status='publishing',attempts=1 WHERE id=?").bind(post.id).run();
    const runId = crypto.randomUUID();
    await e.DB.prepare("INSERT INTO runs(id,post_id,status,created_at,dispatched_at) VALUES(?,?,'dispatched',?,?)")
      .bind(runId, post.id, now(), now())
      .run();
    const createBatch = vi.fn(async () => []);
    const fake = {
      ...e,
      PUBLISH: {
        createBatch,
        get: async (id: string) => ({ status: async () => ({ status: id === runId ? 'errored' : 'running' }) }),
      },
    } as unknown as Env;
    await dispatch(fake);
    let row: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(row.status).toBe('failed');
    expect(JSON.parse(row.data)).toEqual({ session: 'sealed-session', autoResume: true });
    // Past the cooldown, the next cron tick re-queues it without any manual review.
    await e.DB.prepare('UPDATE posts SET updated_at=? WHERE id=?')
      .bind(new Date(Date.now() - 10 * 60 * 1000).toISOString(), post.id)
      .run();
    await dispatch(fake);
    row = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(row.status).toBe('pending');
    expect(JSON.parse(row.data).session).toBe('sealed-session');
    expect((await e.DB.prepare('SELECT status FROM posts WHERE id=?').bind(post.id).first<any>()).status).toBe('publishing');
    expect(createBatch).toHaveBeenCalledTimes(1);
  });
  it('uploads the chosen image as a YouTube video thumbnail', async () => {
    const { post, media } = await seed();
    const thumbnail = crypto.randomUUID();
    await e.MEDIA.put(thumbnail, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'image/jpeg' } });
    await e.DB.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?)').bind(thumbnail, user, thumbnail, 'cover.jpg', 'image/jpeg', 3, now()).run();
    await e.DB.prepare('UPDATE posts SET thumbnail_media_id=? WHERE id=?').bind(thumbnail, post.id).run();
    await e.DB.prepare("UPDATE targets SET status='processing',data=? WHERE post_id=?").bind(JSON.stringify({ youtubeFormat: 'video', id: 'video123' }), post.id).run();
    await saveCredential(e, user, 'google', { accessToken: 'test', expiryDate: Date.now() + 3600000 });
    mockProvider('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=video123&uploadType=media', { items: [] }, 'POST');
    const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
    expect(await youtubeChunk(e, current, media)).toBe(true);
    const target: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(target.status).toBe('success');
    expect(JSON.parse(target.data).id).toBe('video123');
  });
  it('does not repeat an uncertain Facebook side effect', async () => {
    const { post, media } = await seed('facebook');
    await e.DB.prepare("UPDATE targets SET status='sending' WHERE post_id=?").bind(post.id).run();
    await expect(publishFacebook(e, post, media)).rejects.toThrow('Verify the Page');
  });
  it('reconciles a published Instagram container', async () => {
    const { post } = await seed('instagram');
    await saveCredential(e, user, 'instagram', {
      accessToken: 'test',
      userId: 'ig',
      expiryDate: Date.now() + 3600000,
    });
    await e.DB.prepare("UPDATE targets SET status='sending',data=? WHERE post_id=?")
      .bind(JSON.stringify({ container: 'container' }), post.id)
      .run();
    mockProvider('https://graph.instagram.com/v25.0/container?fields=status_code', {
      status_code: 'PUBLISHED',
    });
    await publishInstagram(e, post);
    expect(
      (await e.DB.prepare('SELECT status FROM targets WHERE post_id=?').bind(post.id).first<any>()).status,
    ).toBe('success');
  });
  it('runs a real Workflow and preserves partial success', async () => {
    const { post } = await seed('youtube');
    await e.DB.prepare("UPDATE targets SET status='success',data=? WHERE post_id=?")
      .bind(JSON.stringify({ id: 'already-published' }), post.id)
      .run();
    await e.DB.prepare("INSERT INTO targets(post_id,platform) VALUES(?,'facebook')").bind(post.id).run();
    const runId = crypto.randomUUID();
    await e.DB.prepare('INSERT INTO runs(id,post_id,created_at) VALUES(?,?,?)')
      .bind(runId, post.id, now())
      .run();
    const inspect = await introspectWorkflowInstance(e.PUBLISH, runId);
    try {
      await inspect.modify(async (m) => {
        await m.disableSleeps();
      });
      await e.PUBLISH.create({ id: runId, params: { runId } });
      await inspect.waitForStatus('complete');
      expect(
        (await e.DB.prepare('SELECT status FROM posts WHERE id=?').bind(post.id).first<any>()).status,
      ).toBe('partial');
      expect(
        (
          await e.DB.prepare("SELECT status FROM targets WHERE post_id=? AND platform='youtube'")
            .bind(post.id)
            .first<any>()
        ).status,
      ).toBe('success');
    } finally {
      await inspect.dispose();
    }
  }, 20000);
  it('recognizes Cloudflare subrequest exhaustion so it is never retried in the same run', () => {
    expect(isSubrequestLimit(new Error('Too many subrequests by single Worker invocation. To configure this limit, refer to x'))).toBe(true);
    expect(isSubrequestLimit(new Error('Cloudflare subrequest limit reached for this run'))).toBe(true);
    expect(isSubrequestLimit(new Error('Provider rejected request (403)'))).toBe(false);
    // 2 external subrequests per chunk: even a 1 GiB video must fit Workers Free's 50-per-run budget.
    expect(YOUTUBE_CHUNK_BYTES % (256 * 1024)).toBe(0);
    expect(Math.ceil((1024 * 1024 ** 2) / YOUTUBE_CHUNK_BYTES) * 2 + 4).toBeLessThan(50);
  });
  it('parses confirmed offsets rather than trusting local progress', () => {
    expect(confirmedOffset(null)).toBe(0);
    expect(confirmedOffset('bytes=0-8388607')).toBe(8388608);
    expect(() => confirmedOffset('bytes=oops')).toThrow();
  });
});

describe('local companion', () => {
  const caps={codex:{installed:true,ready:true,version:'test',detail:'Ready'},antigravity:{installed:false,ready:false,version:'',detail:'Missing'}};
  async function paired() {
    const pair=await (await call('/api/companion/devices/pairing','POST')).json() as any;
    const response=await call('/api/companion/pair','POST',{code:pair.code,name:'Test PC'},false);
    expect(response.status).toBe(200);
    const d=await response.json() as any;
    const headers={Authorization:`Bearer ${d.token}`};
    await call('/api/companion/poll','POST',caps,false,headers);
    return {...d,headers,code:pair.code};
  }
  async function enqueue() {
    await call('/api/settings','PUT',{...defaultSettings,aiRoutes:{...defaultSettings.aiRoutes,hashtags:'codex:local',thumbnailCopy:'codex:local'}});
    const key=crypto.randomUUID();
    const response=await call('/api/ai/hashtags','POST',{title:'Kerala',caption:'Travel' },true,{'Idempotency-Key':key});
    expect(response.status).toBe(202);
    return {...await response.json() as any,key};
  }
  it('pairs once, queues idempotently, claims once and validates completion',async()=>{
    const d=await paired();
    expect((await call('/api/companion/pair','POST',{code:d.code,name:'Other'},false)).status).toBe(400);
    const q=await enqueue();
    const again=await (await call('/api/ai/hashtags','POST',{title:'Kerala'},true,{'Idempotency-Key':q.key})).json() as any;
    expect(again.jobId).toBe(q.jobId);
    const {job}=await (await call('/api/companion/poll','POST',caps,false,d.headers)).json() as any;
    expect(job.id).toBe(q.jobId);
    expect((await (await call('/api/companion/poll','POST',caps,false,d.headers)).json() as any).job).toBeNull();
    expect((await call(`/api/companion/jobs/${job.id}/complete`,'POST',{lease:job.lease,result:{hashtags:'not hashtags'}},false,d.headers)).status).toBe(400);
    const complete={lease:job.lease,result:{hashtags:'#Kerala #Travel'}};
    expect((await call(`/api/companion/jobs/${job.id}/complete`,'POST',complete,false,d.headers)).status).toBe(200);
    expect((await call(`/api/companion/jobs/${job.id}/complete`,'POST',complete,false,d.headers)).status).toBe(200);
    const saved=await (await call(`/api/companion/requests/${job.id}`)).json() as any;
    expect(saved.status).toBe('succeeded');expect(saved.result.hashtags).toBe('#Kerala #Travel');
  });
  it('rejects offline providers and protects pairing with session/CSRF',async()=>{
    expect((await call('/api/companion/devices/pairing','POST',undefined,false)).status).toBe(401);
    expect((await call('/api/companion/devices/pairing','POST',undefined,true,{'X-CSRF-Token':'wrong'})).status).toBe(403);
    await call('/api/settings','PUT',{...defaultSettings,aiRoutes:{...defaultSettings.aiRoutes,hashtags:'codex:local'}});
    expect((await call('/api/ai/hashtags','POST',{title:'Test'},true,{'Idempotency-Key':crypto.randomUUID()})).status).toBe(409);
  });
  it('enforces cancellation, device revocation and lease expiry',async()=>{
    const d=await paired(), q=await enqueue();
    const {job}=await (await call('/api/companion/poll','POST',caps,false,d.headers)).json() as any;
    await call(`/api/companion/requests/${q.jobId}`,'DELETE');
    expect((await (await call(`/api/companion/jobs/${job.id}/heartbeat`,'POST',{lease:job.lease},false,d.headers)).json() as any).active).toBe(false);
    expect((await call(`/api/companion/jobs/${job.id}/complete`,'POST',{lease:job.lease,result:{hashtags:'#Test'}},false,d.headers)).status).toBe(409);
    const q2=await enqueue();
    const {job:j2}=await (await call('/api/companion/poll','POST',caps,false,d.headers)).json() as any;
    await e.DB.prepare('UPDATE companion_jobs SET lease_until=0 WHERE id=?').bind(j2.id).run();
    expect((await (await call(`/api/companion/requests/${q2.jobId}`)).json() as any).status).toBe('expired');
    await call(`/api/companion/devices/${d.id}`,'DELETE');
    expect((await call('/api/companion/poll','POST',caps,false,d.headers)).status).toBe(401);
  });
  it('denies other devices and other users access to a job',async()=>{
    const d=await paired(),q=await enqueue();
    const {job}=await (await call('/api/companion/poll','POST',caps,false,d.headers)).json() as any;
    const other=await paired();
    expect((await call(`/api/companion/jobs/${job.id}/complete`,'POST',{lease:job.lease,result:{hashtags:'#Test'}},false,other.headers)).status).toBe(404);
    await e.DB.prepare('INSERT INTO users VALUES(?,?,?,?)').bind('other-user','owner@example.com','Other',now()).run();
    await e.DB.prepare('INSERT INTO sessions VALUES(?,?,?,?)').bind(await hash('other-token'),'other-user',csrf,Date.now()+60000).run();
    expect((await call(`/api/companion/requests/${q.jobId}`,'GET',undefined,true,{Cookie:'pp_session=other-token'})).status).toBe(404);
  });
});
describe('Instagram channels', () => {
  const igEnv = { ...e, INSTAGRAM_APP_ID: 'ig-app', INSTAGRAM_APP_SECRET: 'ig-secret' } as Env;
  async function connectChannel(env: Env, username: string, igId: string) {
    await e.DB.prepare('INSERT INTO accounts(user_id,platform,data) VALUES(?,?,?)')
      .bind(user, `instagram:${igId}`, JSON.stringify({ platform: 'instagram', connected: true, accountId: igId, username, displayName: `@${username}` }))
      .run();
    await saveCredential(env, user, `instagram:${igId}`, { accessToken: `token-${igId}`, userId: igId, expiryDate: Date.now() + 30 * 86400000 });
  }
  async function connectDefault(username: string, igId: string) {
    await e.DB.prepare('INSERT INTO accounts(user_id,platform,data) VALUES(?,?,?)')
      .bind(user, 'instagram', JSON.stringify({ platform: 'instagram', connected: true, accountId: igId, displayName: `@${username}` }))
      .run();
    await saveCredential(e, user, 'instagram', { accessToken: 'default-token', userId: igId, expiryDate: Date.now() + 30 * 86400000 });
  }
  async function oauthFetch(path: string, cookie: string) {
    const ctx = createExecutionContext();
    const response = await app.fetch(new Request(`${e.APP_ORIGIN}${path}`, { headers: { Cookie: `pp_session=${token}; ${cookie}` }, redirect: 'manual' }), igEnv, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  it('adds an extra Instagram account without replacing the default', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const start = await oauthFetch('/api/oauth/instagram/start?add=1', '');
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get('Location')!);
    expect(authorize.searchParams.get('force_reauth')).toBe('true');
    const state = authorize.searchParams.get('state')!;
    expect(start.headers.get('Set-Cookie')).toContain('pp_state_instagram-channel=');
    mockProvider('https://api.instagram.com/oauth/access_token', { access_token: 'short', user_id: 222 }, 'POST');
    mockProvider(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: 'ig-secret', access_token: 'short' })}`, { access_token: 'long', expires_in: 5184000 });
    mockProvider(`https://graph.instagram.com/v25.0/me?${new URLSearchParams({ fields: 'user_id,username,name' })}`, { user_id: '222', username: 'jithin_the_designer' });
    const done = await oauthFetch(`/api/oauth/instagram/callback?code=abc&state=${encodeURIComponent(state)}`, `pp_state_instagram-channel=${state}`);
    expect(done.headers.get('Location')).toBe(`${e.APP_ORIGIN}/accounts?connected=instagram&channel=jithin_the_designer`);
    const providers = (await e.DB.prepare('SELECT provider FROM credentials WHERE user_id=? ORDER BY provider').bind(user).all<{ provider: string }>()).results.map((r) => r.provider);
    expect(providers).toEqual(['instagram', 'instagram:222']);
    const accounts = await (await call('/api/accounts')).json() as any;
    expect(accounts.accounts.instagram.accountId).toBe('111');
    expect(Object.keys(accounts.accounts).sort()).toEqual(['facebook', 'instagram', 'youtube']);
    expect(accounts.instagramChannels.map((c: any) => [c.accountId, c.username, c.isDefault])).toEqual([
      ['111', 'drpoojasatheesh', true],
      ['222', 'jithin_the_designer', false],
    ]);
    expect((await call('/api/oauth/instagram/channels/222/disconnect', 'POST')).status).toBe(200);
    expect((await (await call('/api/channels')).json() as any).instagram).toHaveLength(1);
  });
  it('posts name their Instagram account by username, profile URL or ID', async () => {
    await connectDefault('drpoojasatheesh', '111');
    await connectChannel(e, 'jithin_the_designer', '222');
    const { media } = await seed('instagram');
    const input = { title: 'Reel', mediaId: media.id, platforms: ['instagram'], action: 'draft' };
    const byUrl = await call('/api/posts', 'POST', { ...input, instagramAccount: 'https://www.instagram.com/Jithin_The_Designer?knvt=MWlteGRuN3I0b2Vicg==' });
    expect(byUrl.status).toBe(201);
    expect((await byUrl.json() as any).instagramAccount).toEqual({ id: '222', username: 'jithin_the_designer' });
    const byHandle = await call('/api/posts', 'POST', { ...input, instagramAccount: '@drpoojasatheesh' });
    expect((await byHandle.json() as any).instagramAccount).toEqual({ id: '111', username: 'drpoojasatheesh' });
    const unknown = await call('/api/posts', 'POST', { ...input, instagramAccount: '@someone_else' });
    expect(unknown.status).toBe(400);
    expect((await unknown.json() as any).error).toContain('@someone_else is not connected');
    expect((await call('/api/posts', 'POST', { ...input, platforms: ['facebook'], instagramAccount: '222' })).status).toBe(400);
  });
  it('stores the trial reel choice, keeps it on edits that omit it, and clears it with null', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const { media } = await seed('instagram');
    const input = { title: 'Reel', mediaId: media.id, platforms: ['instagram'], action: 'draft', instagramAccount: '@drpoojasatheesh' };
    const created = await call('/api/posts', 'POST', { ...input, instagramTrial: 'performance' });
    expect(created.status).toBe(201);
    const post = await created.json() as any;
    expect(post.instagramTrial).toBe('performance');
    const kept = await (await call(`/api/posts/${post.id}`, 'PUT', input)).json() as any;
    expect(kept.instagramTrial).toBe('performance');
    const manual = await (await call(`/api/posts/${post.id}`, 'PUT', { ...input, instagramTrial: 'manual' })).json() as any;
    expect(manual.instagramTrial).toBe('manual');
    const cleared = await (await call(`/api/posts/${post.id}`, 'PUT', { ...input, instagramTrial: null })).json() as any;
    expect(cleared.instagramTrial).toBeNull();
    expect((await (await call('/api/posts', 'POST', input)).json() as any).instagramTrial).toBeNull();
    const wrong = await call('/api/posts', 'POST', { ...input, instagramAccount: undefined, platforms: ['instagram', 'facebook'], instagramTrial: 'manual' });
    expect(wrong.status).toBe(400);
    expect((await call('/api/posts', 'POST', { ...input, instagramTrial: 'everyone' })).status).toBe(400);
    await e.DB.prepare('UPDATE media SET mime=? WHERE id=?').bind('image/jpeg', media.id).run();
    const image = await call('/api/posts', 'POST', { ...input, instagramTrial: 'manual' });
    expect(image.status).toBe(400);
    expect((await image.json() as any).error).toContain('Only a reel');
  });
  it('creates a trial reel container with trial_params and without share_to_feed', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const publicEnv = { ...e, APP_ORIGIN: 'https://postpilot.example' } as Env;
    for (const [trial, strategy] of [['manual', 'MANUAL'], ['performance', 'SS_PERFORMANCE']] as const) {
      const { post, media } = await seed('instagram');
      await e.DB.prepare('UPDATE posts SET instagram_trial=? WHERE id=?').bind(trial, post.id).run();
      const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
      mockProvider('https://graph.instagram.com/v25.0/111/media', { id: `container-${trial}` }, 'POST');
      sent = [];
      await createInstagram(publicEnv, current, media);
      const request = sent.find((r) => r.url.endsWith('/111/media'))!;
      expect(request.headers['Content-Type']).toBe('application/json');
      const body = JSON.parse(String(request.body));
      expect(body.media_type).toBe('REELS');
      expect(body.trial_params).toEqual({ graduation_strategy: strategy });
      expect(body.share_to_feed).toBeUndefined();
      expect(body.video_url).toContain('https://postpilot.example/');
    }
  });
  it('creates a normal reel container shared to the feed, with no trial_params', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const { post, media } = await seed('instagram');
    const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
    mockProvider('https://graph.instagram.com/v25.0/111/media', { id: 'container-normal' }, 'POST');
    sent = [];
    await createInstagram({ ...e, APP_ORIGIN: 'https://postpilot.example' } as Env, current, media);
    const body = sent.find((r) => r.url.endsWith('/111/media'))!.body as URLSearchParams;
    expect(body).toBeInstanceOf(URLSearchParams);
    expect(body.get('media_type')).toBe('REELS');
    expect(body.get('share_to_feed')).toBe('true');
    expect(body.get('trial_params')).toBeNull();
  });
  it('stores the AI label, keeps it on edits that omit it, clears it with false', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const { media } = await seed('instagram');
    const input = { title: 'Reel', mediaId: media.id, platforms: ['instagram'], action: 'draft', instagramAccount: '@drpoojasatheesh' };
    const post = await (await call('/api/posts', 'POST', { ...input, aiGenerated: true })).json() as any;
    expect(post.aiGenerated).toBe(true);
    expect((await (await call(`/api/posts/${post.id}`, 'PUT', input)).json() as any).aiGenerated).toBe(true);
    expect((await (await call(`/api/posts/${post.id}`, 'PUT', { ...input, aiGenerated: false })).json() as any).aiGenerated).toBe(false);
    expect((await (await call('/api/posts', 'POST', input)).json() as any).aiGenerated).toBe(false);
  });
  it('sends is_ai_generated on normal and trial reel containers when the post is marked AI', async () => {
    await connectDefault('drpoojasatheesh', '111');
    const publicEnv = { ...e, APP_ORIGIN: 'https://postpilot.example' } as Env;
    for (const trial of [null, 'performance'] as const) {
      const { post, media } = await seed('instagram');
      await e.DB.prepare('UPDATE posts SET instagram_trial=?,ai_generated=1 WHERE id=?').bind(trial, post.id).run();
      const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
      mockProvider('https://graph.instagram.com/v25.0/111/media', { id: `container-ai-${trial}` }, 'POST');
      sent = [];
      await createInstagram(publicEnv, current, media);
      const body = sent.find((r) => r.url.endsWith('/111/media'))!.body;
      if (trial) expect(JSON.parse(String(body)).is_ai_generated).toBe(true);
      else expect((body as URLSearchParams).get('is_ai_generated')).toBe('true');
    }
    const { post, media } = await seed('instagram');
    const plain = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
    mockProvider('https://graph.instagram.com/v25.0/111/media', { id: 'container-plain' }, 'POST');
    sent = [];
    await createInstagram(publicEnv, plain, media);
    expect((sent.find((r) => r.url.endsWith('/111/media'))!.body as URLSearchParams).get('is_ai_generated')).toBeNull();
  });
  it('publishes with the channel token and account, not the default', async () => {
    await connectDefault('drpoojasatheesh', '111');
    await connectChannel(e, 'jithin_the_designer', '222');
    const { post, media } = await seed('instagram');
    await e.DB.prepare('UPDATE posts SET instagram_account=?,instagram_username=? WHERE id=?').bind('222', 'jithin_the_designer', post.id).run();
    const current = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(post.id).first<PostRow>())!;
    mockProvider('https://graph.instagram.com/v25.0/222/media', { id: 'container-222' }, 'POST');
    await createInstagram({ ...e, APP_ORIGIN: 'https://postpilot.example' } as Env, current, media);
    const target: any = await e.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(post.id).first();
    expect(JSON.parse(target.data)).toEqual({ container: 'container-222' });
    await e.DB.prepare("DELETE FROM credentials WHERE provider='instagram:222'").run();
    await e.DB.prepare("UPDATE targets SET data='{}' WHERE post_id=?").bind(post.id).run();
    await expect(createInstagram({ ...e, APP_ORIGIN: 'https://postpilot.example' } as Env, current, media)).rejects.toThrow('no longer connected');
  });
  describe('stats', () => {
    const at = Date.parse('2026-12-09T12:00:00Z');
    const graph = (path: string, params: Record<string, string>) => `https://graph.instagram.com/v25.0/${path}?${new URLSearchParams(params)}`;
    const listUrl = graph('111/media', { fields: 'id,media_type,permalink,shortcode,thumbnail_url,timestamp,like_count,comments_count', limit: '50' });
    const start = Date.parse('2026-12-07T00:00:00Z') / 1000;
    const accountUrl = (metrics: string[]) => graph('111/insights', { metric: metrics.join(','), metric_type: 'total_value', period: 'day', since: String(start), until: String(start + 86400) });
    it('lists posts, reads each post and the account, keeps a history, and waits until the next read is due', async () => {
      await connectDefault('drpoojasatheesh', '111');
      mockProvider(listUrl, { data: [
        { id: 'm1', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/abc/', timestamp: '2026-12-08T10:00:00+0000', like_count: 5, comments_count: 1 },
        { id: 'm2', media_type: 'IMAGE', permalink: 'https://www.instagram.com/p/def/', timestamp: '2026-10-01T10:00:00+0000', like_count: 2, comments_count: 0 },
      ] });
      mockProvider(graph('111', { fields: 'followers_count,media_count' }), { followers_count: 1200, media_count: 40 });
      mockProvider(accountUrl(ACCOUNT_METRICS), { data: [{ name: 'views', total_value: { value: 5000 } }, { name: 'reach', total_value: { value: 3000 } }] });
      // One reel metric is refused: the reel is read again with the core metrics.
      mockProvider(graph('m1/insights', { metric: REEL_METRICS.join(',') }), { error: { message: '(#100) metric is not supported', code: 100 } }, 'GET', 400);
      mockProvider(graph('m1/insights', { metric: CORE_METRICS.join(',') }), { data: [{ name: 'views', period: 'lifetime', values: [{ value: 900 }] }, { name: 'shares', values: [{ value: 12 }] }] });
      mockProvider(graph('m2/insights', { metric: CORE_METRICS.join(',') }), { data: [{ name: 'views', values: [{ value: 300 }] }] });
      const summary = await syncInstagramStats(e, { budget: 10, at });
      expect(summary).toMatchObject({ listed: 2, refreshed: 2, failed: 0, errors: [] });
      const stats = await (await call('/api/instagram/stats?account=@drpoojasatheesh')).json() as any;
      expect(stats.account).toEqual({ id: '111', username: 'drpoojasatheesh' });
      expect(stats.media.map((m: any) => m.id)).toEqual(['m1', 'm2']);
      expect(stats.media[0]).toMatchObject({ mediaType: 'VIDEO', likeCount: 5, metrics: { views: 900, shares: 12 } });
      expect(stats.media[0].history).toEqual([expect.objectContaining({ ageHours: 26, metrics: { views: 900, shares: 12 } })]);
      expect(stats.days).toEqual(expect.arrayContaining([
        expect.objectContaining({ day: '2026-12-09', followers: 1200, mediaCount: 40 }),
        expect.objectContaining({ day: '2026-12-07', metrics: { views: 5000, reach: 3000 } }),
      ]));
      // Nothing is due yet, so a second pass makes no Instagram requests (an unexpected one would throw).
      expect(await syncInstagramStats(e, { budget: 10, at: at + 60000 })).toMatchObject({ calls: 0 });
      const row: any = await e.DB.prepare("SELECT next_fetch_at FROM ig_media WHERE media_id='m1'").first();
      expect(row.next_fetch_at).toBe(at + 6 * 3600000);
    });
    it('reads new posts often and old posts rarely', () => {
      const day = 86400000;
      expect(nextFetchAt(new Date(at - day).toISOString(), at)).toBe(at + 6 * 3600000);
      expect(nextFetchAt(new Date(at - 5 * day).toISOString(), at)).toBe(at + day);
      expect(nextFetchAt(new Date(at - 20 * day).toISOString(), at)).toBe(at + 3 * day);
      expect(nextFetchAt(new Date(at - 200 * day).toISOString(), at)).toBe(at + 30 * day);
    });
    it('asks for the stats permission and says to reconnect when Instagram refuses it', async () => {
      await connectDefault('drpoojasatheesh', '111');
      const startLogin = await oauthFetch('/api/oauth/instagram/start', '');
      expect(new URL(startLogin.headers.get('Location')!).searchParams.get('scope')).toContain('instagram_business_manage_insights');
      mockProvider(listUrl, { error: { message: 'Application does not have permission for this action', code: 10 } }, 'GET', 403);
      const summary = await syncInstagramStats(e, { budget: 10, at });
      expect(summary.errors[0]).toContain('Reconnect @drpoojasatheesh');
      const stats = await (await call('/api/instagram/stats')).json() as any;
      expect(stats.state.error).toContain('Reconnect @drpoojasatheesh');
      // It waits before trying again, instead of asking Instagram every 5 minutes.
      expect(await syncInstagramStats(e, { budget: 10, at: at + 60000 })).toMatchObject({ calls: 0 });
      // Connecting the account again lifts the wait at once.
      await e.DB.prepare("UPDATE accounts SET data=json_set(data,'$.connectedAt',?) WHERE platform='instagram'").bind(new Date(at + 120000).toISOString()).run();
      mockProvider(listUrl, { data: [] });
      mockProvider(graph('111', { fields: 'followers_count,media_count' }), { followers_count: 1201, media_count: 40 });
      mockProvider(accountUrl(ACCOUNT_METRICS), { data: [{ name: 'views', total_value: { value: 10 } }] });
      expect(await syncInstagramStats(e, { budget: 10, at: at + 180000 })).toMatchObject({ calls: 3, errors: [] });
      expect((await (await call('/api/instagram/stats')).json() as any).state.error).toBeNull();
    });
    it('skips one post Instagram cannot open and reads the rest, without asking to reconnect', async () => {
      await connectDefault('drpoojasatheesh', '111');
      mockProvider(listUrl, { data: [
        { id: 'gone', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/gone/', timestamp: '2026-12-08T09:00:00+0000' },
        { id: 'm1', media_type: 'VIDEO', permalink: 'https://www.instagram.com/reel/abc/', timestamp: '2026-12-08T10:00:00+0000' },
      ] });
      mockProvider(graph('111', { fields: 'followers_count,media_count' }), { followers_count: 1200, media_count: 40 });
      mockProvider(accountUrl(ACCOUNT_METRICS), { data: [{ name: 'views', total_value: { value: 5000 } }] });
      const unsupported = { error: { message: "Unsupported get request. Object with ID 'gone' does not exist, cannot be loaded due to missing permissions, or does not support this operation", code: 100, error_subcode: 33 } };
      mockProvider(graph('gone/insights', { metric: REEL_METRICS.join(',') }), unsupported, 'GET', 400);
      mockProvider(graph('gone/insights', { metric: CORE_METRICS.join(',') }), unsupported, 'GET', 400);
      mockProvider(graph('m1/insights', { metric: REEL_METRICS.join(',') }), { data: [{ name: 'views', values: [{ value: 900 }] }, { name: 'reels_skip_rate', values: [{ value: 54.1 }] }] });
      const summary = await syncInstagramStats(e, { budget: 10, at });
      expect(summary).toMatchObject({ refreshed: 1, failed: 1, errors: [] });
      const stats = await (await call('/api/instagram/stats?account=@drpoojasatheesh')).json() as any;
      expect(stats.state.error).toBeNull();
      expect(stats.media.find((m: any) => m.id === 'm1').metrics).toEqual({ views: 900, reels_skip_rate: 54.1 });
      expect(stats.media.find((m: any) => m.id === 'gone').metricsError).toContain('does not exist');
      const row: any = await e.DB.prepare("SELECT next_fetch_at FROM ig_media WHERE media_id='gone'").first();
      expect(row.next_fetch_at).toBe(at + 7 * 86400000);
    });
  });
});
describe('connecting from another app', () => {
  const igEnv = { ...e, INSTAGRAM_APP_ID: 'ig-app', INSTAGRAM_APP_SECRET: 'ig-secret' } as Env;
  async function raw(path: string, init: RequestInit = {}, env: Env = igEnv) {
    const ctx = createExecutionContext();
    const response = await app.fetch(new Request(`${e.APP_ORIGIN}${path}`, { redirect: 'manual', ...init }), env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  const pair = new URLSearchParams({ name: 'PractiReel', redirect_uri: 'https://reels.example/api/postpilot/paired', state: 'state-123456' });
  it('pairs an app with one Allow click and a one-time code', async () => {
    const signedOut = await raw(`/api/connect/app?${pair}`);
    expect(await signedOut.text()).toContain('Sign in with Google');
    const allowPage = await raw(`/api/connect/app?${pair}`, { headers: { Cookie: `pp_session=${token}` } });
    // no-referrer would make the browser post the form with Origin: null, which the check below refuses.
    expect(allowPage.headers.get('Referrer-Policy')).toBe('same-origin');
    const allow = await allowPage.text();
    expect(allow).toContain('Allow PractiReel?');
    expect(allow).toContain('https://reels.example');
    const form = new URLSearchParams({ name: 'PractiReel', redirect_uri: 'https://reels.example/api/postpilot/paired', state: 'state-123456', csrf });
    const forged = await raw('/api/connect/app', { method: 'POST', body: new URLSearchParams({ ...Object.fromEntries(form), csrf: 'wrong' }), headers: { Cookie: `pp_session=${token}`, Origin: e.APP_ORIGIN } });
    expect(forged.status).toBe(403);
    const allowed = await raw('/api/connect/app', { method: 'POST', body: form, headers: { Cookie: `pp_session=${token}`, Origin: e.APP_ORIGIN } });
    const back = new URL(allowed.headers.get('Location')!);
    expect(back.origin + back.pathname).toBe('https://reels.example/api/postpilot/paired');
    expect(back.searchParams.get('state')).toBe('state-123456');
    const code = back.searchParams.get('code')!;
    const exchange = (redirect_uri: string) => raw('/api/connect/app/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, redirect_uri }) });
    expect((await exchange('https://evil.example/cb')).status).toBe(400);
    // A wrong redirect_uri used the code up; pair again for the real exchange.
    const again = await raw('/api/connect/app', { method: 'POST', body: form, headers: { Cookie: `pp_session=${token}`, Origin: e.APP_ORIGIN } });
    const code2 = new URL(again.headers.get('Location')!).searchParams.get('code')!;
    const issued = await raw('/api/connect/app/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2, redirect_uri: 'https://reels.example/api/postpilot/paired' }) });
    expect(issued.status).toBe(201);
    const { token: key } = await issued.json() as { token: string };
    expect((await raw('/api/channels', { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);
    expect((await raw('/api/connect/app/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code2, redirect_uri: 'https://reels.example/api/postpilot/paired' }) })).status).toBe(400);
  });
  it('refuses plain-http return addresses outside localhost', async () => {
    const bad = new URLSearchParams({ name: 'X', redirect_uri: 'http://reels.example/cb', state: 'state-123456' });
    expect((await raw(`/api/connect/app?${bad}`)).status).toBe(400);
  });
  it('a connect link lets a clinic add its Instagram without a PostPilot login', async () => {
    const created = await call('/api/keys', 'POST', { name: 'PractiReel' });
    const { token: key } = await created.json() as { token: string };
    const linkResponse = await raw('/api/connect/instagram', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo: 'https://reels.example/api/instagram/connected?s=abc' }) });
    expect(linkResponse.status).toBe(201);
    const { url } = await linkResponse.json() as { url: string };
    const path = new URL(url).pathname;
    const open = await raw(path);
    expect(open.status).toBe(302);
    const authorize = new URL(open.headers.get('Location')!);
    expect(authorize.origin).toBe('https://www.instagram.com');
    expect(authorize.searchParams.get('force_reauth')).toBe('true');
    const state = authorize.searchParams.get('state')!;
    expect((await raw(path)).status).toBe(410);
    mockProvider('https://api.instagram.com/oauth/access_token', { access_token: 'short', user_id: 222 }, 'POST');
    mockProvider(`https://graph.instagram.com/access_token?${new URLSearchParams({ grant_type: 'ig_exchange_token', client_secret: 'ig-secret', access_token: 'short' })}`, { access_token: 'long', expires_in: 5184000 });
    mockProvider(`https://graph.instagram.com/v25.0/me?${new URLSearchParams({ fields: 'user_id,username,name' })}`, { user_id: '222', username: 'jithin_the_designer' });
    // No pp_session: the phone that opened the link only has the state cookie.
    const done = await raw(`/api/oauth/instagram/callback?code=abc&state=${encodeURIComponent(state)}`, { headers: { Cookie: `pp_state_instagram-channel=${state}` } });
    expect(done.headers.get('Location')).toBe('https://reels.example/api/instagram/connected?s=abc&instagram=connected&handle=jithin_the_designer');
    const channels = await (await call('/api/channels')).json() as any;
    expect(channels.instagram.map((ch: any) => ch.username)).toEqual(['jithin_the_designer']);
  });
  it('a denied Instagram login goes back to the app with the error', async () => {
    const created = await call('/api/keys', 'POST', { name: 'PractiReel' });
    const { token: key } = await created.json() as { token: string };
    const { url } = await (await raw('/api/connect/instagram', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo: 'https://reels.example/back' }) })).json() as { url: string };
    const state = new URL((await raw(new URL(url).pathname)).headers.get('Location')!).searchParams.get('state')!;
    const denied = await raw(`/api/oauth/instagram/callback?error=access_denied&state=${encodeURIComponent(state)}`, { headers: { Cookie: `pp_state_instagram-channel=${state}` } });
    const back = new URL(denied.headers.get('Location')!);
    expect(back.origin + back.pathname).toBe('https://reels.example/back');
    expect(back.searchParams.get('instagram')).toBe('error');
  });
  it('the default Instagram callback still needs a session', async () => {
    expect((await raw('/api/oauth/instagram/callback?code=x&state=y')).status).toBe(401);
  });
});

describe('YouTube channels and quota', () => {
  const ytEnv = { ...e, GOOGLE_CLIENT_ID: 'g-client', GOOGLE_CLIENT_SECRET: 'g-secret' } as Env;
  async function raw(path: string, init: RequestInit = {}, env: Env = ytEnv) {
    const ctx = createExecutionContext();
    const response = await app.fetch(new Request(`${e.APP_ORIGIN}${path}`, { redirect: 'manual', ...init }), env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }
  async function connectYouTube(channelId: string, title: string, extra = true) {
    await e.DB.prepare('INSERT INTO accounts(user_id,platform,data) VALUES(?,?,?)')
      .bind(user, extra ? `youtube:${channelId}` : 'youtube', JSON.stringify({ platform: 'youtube', connected: true, accountId: channelId, displayName: title, handle: `@${title.toLowerCase()}` }))
      .run();
    await saveCredential(e, user, extra ? `google:${channelId}` : 'google', { accessToken: `token-${channelId}`, refreshToken: 'r', expiryDate: Date.now() + 3600000 });
  }
  it('works out the Pacific quota day and the next reset', () => {
    // 10 Dec 2026 06:00 UTC is still 9 Dec in California; the reset is 10 Dec 08:00 UTC (PST).
    expect(pacificDay(Date.UTC(2026, 11, 10, 6))).toBe('2026-12-09');
    expect(new Date(nextQuotaReset(Date.UTC(2026, 11, 10, 6))).toISOString()).toBe('2026-12-10T08:00:00.000Z');
    // Summer (PDT): midnight is 07:00 UTC.
    expect(new Date(nextQuotaReset(Date.UTC(2026, 6, 1, 12))).toISOString()).toBe('2026-07-02T07:00:00.000Z');
  });
  it('a connect link adds a clinic YouTube channel without a PostPilot login', async () => {
    const { token: key } = await (await call('/api/keys', 'POST', { name: 'PractiReel' })).json() as { token: string };
    const link = await raw('/api/connect/youtube', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo: 'https://reels.example/api/youtube/connected?s=abc' }) });
    expect(link.status).toBe(201);
    const path = new URL((await link.json() as { url: string }).url).pathname;
    const open = await raw(path);
    const authorize = new URL(open.headers.get('Location')!);
    expect(authorize.origin).toBe('https://accounts.google.com');
    expect(authorize.searchParams.get('prompt')).toBe('consent select_account');
    expect(authorize.searchParams.get('scope')).toContain('youtube.upload');
    const state = authorize.searchParams.get('state')!;
    expect((await raw(path)).status).toBe(410);
    mockProvider('https://oauth2.googleapis.com/token', { access_token: 'yt-access', refresh_token: 'yt-refresh', expires_in: 3600 }, 'POST');
    mockProvider('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', { items: [{ id: 'UCclinic1234567890', snippet: { title: 'Smile Craft', customUrl: '@smilecraft' } }] });
    const done = await raw(`/api/oauth/google/callback?code=abc&state=${encodeURIComponent(state)}`, { headers: { Cookie: `pp_state_youtube-channel=${state}` } });
    expect(done.headers.get('Location')).toBe('https://reels.example/api/youtube/connected?s=abc&youtube=connected&channel=UCclinic1234567890&title=Smile+Craft');
    const channels = await (await call('/api/channels')).json() as any;
    expect(channels.youtube.map((ch: any) => [ch.channelId, ch.title, ch.handle, ch.isDefault])).toEqual([['UCclinic1234567890', 'Smile Craft', '@smilecraft', false]]);
    expect(channels.youtubeQuota.uploadsLeft).toBe(6);
    expect((await call('/api/oauth/youtube/channels/UCclinic1234567890/disconnect', 'POST')).status).toBe(200);
    expect((await (await call('/api/channels')).json() as any).youtube).toHaveLength(0);
  });
  it('a cancelled Google sign-in goes back to the app with a YouTube error', async () => {
    const { token: key } = await (await call('/api/keys', 'POST', { name: 'PractiReel' })).json() as { token: string };
    const { url } = await (await raw('/api/connect/youtube', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ returnTo: 'https://reels.example/back' }) })).json() as { url: string };
    const state = new URL((await raw(new URL(url).pathname)).headers.get('Location')!).searchParams.get('state')!;
    const denied = await raw(`/api/oauth/google/callback?error=access_denied&state=${encodeURIComponent(state)}`, { headers: { Cookie: `pp_state_youtube-channel=${state}` } });
    expect(new URL(denied.headers.get('Location')!).searchParams.get('youtube')).toBe('error');
  });
  it('posts name their YouTube channel and privacy, and upload with that channel token', async () => {
    await connectYouTube('UCdefault123456789', 'Main', false);
    await connectYouTube('UCclinic1234567890', 'Clinic');
    const { media } = await seed('youtube');
    const created = await call('/api/posts', 'POST', { title: 'Short', caption: 'About crowns #Shorts', mediaId: media.id, platforms: ['youtube'], action: 'draft', youtubeFormat: 'short', videoMetadata: { width: 1080, height: 1920, duration: 40 }, youtubeChannel: '@clinic', youtubePrivacy: 'unlisted' });
    expect(created.status).toBe(201);
    const json = await created.json() as any;
    expect(json.youtubeChannel).toEqual({ id: 'UCclinic1234567890' });
    expect(json.youtubePrivacy).toBe('unlisted');
    expect((await call('/api/posts', 'POST', { title: 'x', mediaId: media.id, platforms: ['youtube'], action: 'draft', youtubeChannel: 'UCunknown000000000' })).status).toBe(400);
    const post = (await e.DB.prepare('SELECT * FROM posts WHERE id=?').bind(json.id).first<PostRow>())!;
    mockProvider('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {}, 'POST');
    // The session response has no Location in the mock, so the upload stops there; what was sent is what matters.
    await expect(youtubeChunk(e, post, media)).rejects.toThrow();
    const start = sent.find((r) => r.url.includes('uploadType=resumable'))!;
    expect(start.headers.Authorization).toBe('Bearer token-UCclinic1234567890');
    expect(JSON.parse(String(start.body)).status.privacyStatus).toBe('unlisted');
  });
  it('waits for the daily limit instead of starting an upload it cannot pay for', async () => {
    await connectYouTube('UCdefault123456789', 'Main', false);
    const { post, media } = await seed('youtube');
    await spendYouTubeUnits(e, 9000);
    await expect(youtubeChunk(e, post, media)).rejects.toThrow(QUOTA_WAIT);
    expect((await (await call('/api/youtube/quota')).json() as any).uploadsLeft).toBe(0);
    // A bigger project quota (set by the app) lets it go ahead.
    expect((await call('/api/youtube/quota', 'PUT', { dailyUnits: 1_000_000 })).status).toBe(200);
    expect((await (await call('/api/youtube/quota')).json() as any).uploadsLeft).toBe(619);
  });
  it('treats Google quotaExceeded as a wait and counts the day as full', async () => {
    await connectYouTube('UCdefault123456789', 'Main', false);
    const { post, media } = await seed('youtube');
    mockProvider('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { error: { errors: [{ reason: 'quotaExceeded' }], message: 'quota' } }, 'POST', 403);
    await expect(youtubeChunk(e, post, media)).rejects.toThrow(QUOTA_WAIT);
    expect((await (await call('/api/youtube/quota')).json() as any).usedUnits).toBe(10000);
  });
  it('a workflow that meets the daily limit puts the post back as scheduled for after the reset', async () => {
    await connectYouTube('UCdefault123456789', 'Main', false);
    const { post } = await seed('youtube');
    await spendYouTubeUnits(e, 10000);
    const runId = crypto.randomUUID();
    await e.DB.prepare('INSERT INTO runs(id,post_id,created_at) VALUES(?,?,?)').bind(runId, post.id, now()).run();
    const inspect = await introspectWorkflowInstance(e.PUBLISH, runId);
    try {
      await inspect.modify(async (m) => { await m.disableSleeps(); });
      await e.PUBLISH.create({ id: runId, params: { runId } });
      await inspect.waitForStatus('complete');
      const row = (await e.DB.prepare('SELECT status,scheduled_for,last_error FROM posts WHERE id=?').bind(post.id).first<any>());
      expect(row.status).toBe('scheduled');
      expect(Date.parse(row.scheduled_for)).toBeGreaterThan(Date.now());
      expect(row.last_error).toContain(QUOTA_WAIT);
      expect((await e.DB.prepare("SELECT status FROM targets WHERE post_id=?").bind(post.id).first<any>()).status).toBe('pending');
    } finally {
      await inspect.dispose();
    }
  }, 20000);
  it('reads channel and video stats once and serves them from the cache', async () => {
    await connectYouTube('UCclinic1234567890', 'Clinic');
    mockProvider('https://www.googleapis.com/youtube/v3/channels?part=statistics&id=UCclinic1234567890', { items: [{ statistics: { subscriberCount: '312', viewCount: '9000', videoCount: '12' } }] });
    mockProvider('https://www.googleapis.com/youtube/v3/videos?part=statistics%2Cstatus&id=vid1234567%2Cgone123456', { items: [{ id: 'vid1234567', statistics: { viewCount: '2100', likeCount: '63', commentCount: '9' }, status: { privacyStatus: 'public' } }] });
    const first = await (await call('/api/youtube/stats?channel=UCclinic1234567890&videos=vid1234567,gone123456')).json() as any;
    expect(first.channel.subscribers).toBe(312);
    expect(first.videos.vid1234567).toMatchObject({ views: 2100, likes: 63, comments: 9 });
    expect(first.videos.gone123456).toMatchObject({ missing: true });
    const again = await (await call('/api/youtube/stats?channel=@clinic&videos=vid1234567')).json() as any;
    expect(again.videos.vid1234567.views).toBe(2100);
    expect((await (await call('/api/youtube/quota')).json() as any).usedUnits).toBe(2);
  });
});
