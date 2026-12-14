import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { Env, PostRow, MediaRow, Target } from './env';
import { now, getCredential, signMedia, seal, unseal, AppError } from './lib';
import { googleToken, facebookGraph, instagramGraph, instagramToken } from './oauth';
import { instagramProviderFor, youtubeProviderFor } from './channels';
import { isQuotaWait, markQuotaExhausted, nextQuotaReset, quotaWaitMessage, spendYouTubeUnits, THUMBNAIL_UNITS, UPLOAD_UNITS, youtubeQuota } from './youtube';
const retry = {
  retries: {
    limit: 4,
    delay: ({ error }: { error: Error }) => {
      const requested = /retry after (\d+) milliseconds/.exec(error.message);
      return requested ? Number(requested[1]) : 10_000;
    },
    backoff: 'exponential',
  },
  timeout: '5 minutes',
} as const;
class ReviewError extends Error {}
export async function target(env: Env, id: string, platform: string) {
  const t = await env.DB.prepare('SELECT * FROM targets WHERE post_id=? AND platform=?')
    .bind(id, platform)
    .first<Target>();
  if (!t) throw new NonRetryableError('Publishing target missing.');
  return { ...t, value: JSON.parse(t.data) };
}
async function save(
  env: Env,
  id: string,
  platform: string,
  status: string,
  data: any,
  error: string | null = null,
) {
  await env.DB.prepare('UPDATE targets SET status=?,data=?,error=? WHERE post_id=? AND platform=?')
    .bind(status, JSON.stringify(data), error, id, platform)
    .run();
}
export function confirmedOffset(range: string | null) {
  if (!range) return 0;
  const match = /^bytes=0-(\d+)$/.exec(range);
  if (!match) throw new NonRetryableError('Invalid resumable upload offset.');
  return Number(match[1]) + 1;
}
async function checked(response: Response) {
  if (response.status === 429 || response.status >= 500) {
    const header = response.headers.get('Retry-After');
    const delay = header
      ? /^\d+$/.test(header)
        ? Number(header) * 1000
        : Date.parse(header) - Date.now()
      : 10000;
    throw new Error(
      `Provider temporarily unavailable; retry after ${Number.isFinite(delay) ? Math.max(10000, delay) : 10000} milliseconds.`,
    );
  }
  if (!response.ok) {
    const reason = await providerReason(response);
    throw new NonRetryableError(
      `Provider rejected request (${response.status}${reason ? `: ${reason}` : ''}); check authorization, format and quota.`,
    );
  }
  return response.json() as Promise<any>;
}
/** Extracts a short, human-readable reason from a Google or Meta error body. */
export async function providerReason(response: Response) {
  try {
    const body: any = JSON.parse(await response.text());
    const e = body?.error;
    const reason = e?.errors?.[0]?.reason || e?.status || e?.type || '';
    const message = typeof e === 'string' ? e : e?.message || e?.error_user_msg || '';
    return [reason, message]
      .filter(Boolean)
      .join(' - ')
      .replace(/https?:\/\/\S+/g, '[url]')
      .replace(/[A-Za-z0-9_\-]{40,}/g, '[redacted]')
      .slice(0, 200);
  } catch {
    return '';
  }
}
// Each chunk costs 2 external subrequests (offset probe + data PUT). Workers Free allows only 50
// external subrequests per Workflow *instance*, shared by every step and retry, so chunks must be
// large. The body is streamed from R2 (never buffered), so size does not cost memory or CPU.
export const YOUTUBE_CHUNK_BYTES = 64 * 1024 ** 2; // must be a multiple of 256 KiB
const YOUTUBE_MAX_SESSION_RESTARTS = 3;
/** Waits between resume rounds when a chunk still fails after the step's own retries. */
export const YOUTUBE_RESUME_DELAYS = ['1 minute', '2 minutes', '5 minutes', '10 minutes', '15 minutes', '30 minutes', '30 minutes', '1 hour'] as const;
export function isTerminal(error: unknown) {
  const e = error as { name?: string } | undefined;
  return error instanceof NonRetryableError || error instanceof AppError || e?.name === 'NonRetryableError';
}
/** Cloudflare's per-instance subrequest cap. Retrying inside the same instance can never succeed. */
export function isSubrequestLimit(error: unknown) {
  return /too many subrequests|subrequest limit reached/i.test(error instanceof Error ? error.message : String(error));
}
async function readFacebook(env: Env, path: string, token: string) {
  return checked(
    await fetch(facebookGraph(env, path), { headers: { Authorization: `Bearer ${token}` } }),
  );
}
async function readInstagram(env: Env, path: string, token: string) {
  return checked(
    await fetch(instagramGraph(env, path), { headers: { Authorization: `Bearer ${token}` } }),
  );
}
async function facebookToken(env: Env, user: string) {
  const grant =
    (await getCredential(env, user, 'facebook')) || (await getCredential(env, user, 'meta'));
  if (!grant) throw new NonRetryableError('Connect Facebook before publishing.');
  return grant.value;
}
/** accountId: the post's Instagram channel (posts.instagram_account); empty = the default account. */
async function instagramGrant(env: Env, user: string, accountId?: string | null) {
  const provider = await instagramProviderFor(env, user, accountId);
  if (!provider) throw new NonRetryableError('That Instagram account is no longer connected. Reconnect it under Accounts.');
  const grant = await getCredential(env, user, provider);
  if (!grant) throw new NonRetryableError('Connect Instagram before publishing.');
  return { ...grant.value, accessToken: await instagramToken(env, user, provider) };
}
async function delivery(env: Env, id: string) {
  if (!env.APP_ORIGIN.startsWith('https://'))
    throw new NonRetryableError('Meta requires a public HTTPS origin.');
  const expires = Date.now() + 2 * 86400000;
  return `${env.APP_ORIGIN}/media-delivery/${id}?${new URLSearchParams({ expires: String(expires), signature: await signMedia(env, id, expires) })}`;
}
/** The token for a post's YouTube channel (posts.youtube_channel; empty = the default channel). */
async function youtubeTokenFor(env: Env, user: string, channelId?: string | null) {
  const provider = await youtubeProviderFor(env, user, channelId);
  if (!provider) throw new NonRetryableError('That YouTube channel is no longer connected. Connect it again.');
  return googleToken(env, user, provider);
}
export async function deletePublishedTarget(env: Env, user: string, platform: string, remoteId: string, instagramAccount?: string | null, youtubeChannel?: string | null) {
  let response: Response;
  if (platform === 'youtube') {
    response = await fetch(`https://www.googleapis.com/youtube/v3/videos?${new URLSearchParams({ id: remoteId })}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${await youtubeTokenFor(env, user, youtubeChannel)}` },
    });
  } else if (platform === 'facebook') {
    const grant = await facebookToken(env, user);
    response = await fetch(facebookGraph(env, remoteId), {
      method: 'DELETE', headers: { Authorization: `Bearer ${grant.pageAccessToken}` },
    });
  } else {
    const grant = await instagramGrant(env, user, instagramAccount);
    response = await fetch(instagramGraph(env, remoteId), {
      method: 'DELETE', headers: { Authorization: `Bearer ${grant.accessToken}` },
    });
  }
  if (!response.ok) await checked(response);
}
export async function youtubeChunk(env: Env, post: PostRow, media: MediaRow) {
  let t = await target(env, post.id, 'youtube');
  if (t.status === 'success') return true;
  if (!media.mime.startsWith('video/')) throw new NonRetryableError('YouTube requires a video.');
  const token = await youtubeTokenFor(env, post.user_id, post.youtube_channel);
  const headers = { Authorization: `Bearer ${token}` };
  const finish = async (id: string) => {
    if (!post.thumbnail_media_id) {
      await save(env, post.id, 'youtube', 'success', { youtubeFormat: t.value.youtubeFormat || 'video', id, url: t.value.youtubeFormat === 'short' ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}` });
      return true;
    }
    if (!t.value.id) {
      t.value = { youtubeFormat: t.value.youtubeFormat || 'video', id };
      await save(env, post.id, 'youtube', 'processing', t.value);
    }
    const thumbnail = await env.DB.prepare('SELECT * FROM media WHERE id=? AND user_id=?').bind(post.thumbnail_media_id, post.user_id).first<MediaRow>();
    if (!thumbnail || !['image/jpeg', 'image/png'].includes(thumbnail.mime) || thumbnail.size > 50 * 1024 ** 2)
      throw new NonRetryableError('YouTube thumbnails must be JPG or PNG and at most 50 MB.');
    const object = await env.MEDIA.get(thumbnail.object_key);
    if (!object) throw new NonRetryableError('Thumbnail image is missing.');
    await checked(await fetch(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?${new URLSearchParams({ videoId: id, uploadType: 'media' })}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': thumbnail.mime, 'Content-Length': String(thumbnail.size) },
      body: await object.arrayBuffer(),
    }));
    await spendYouTubeUnits(env, THUMBNAIL_UNITS);
    await save(env, post.id, 'youtube', 'success', { youtubeFormat: t.value.youtubeFormat || 'video', id, url: t.value.youtubeFormat === 'short' ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}` });
    return true;
  };
  if (t.value.id) return finish(t.value.id);
  let session: string;
  if (t.value.session) {
    session = await unseal<string>(env, t.value.session, `${post.id}:youtube-session`);
  } else {
    // The project's daily quota is shared by every channel: wait for the reset rather than fail.
    const quota = await youtubeQuota(env);
    if (quota.usedUnits + UPLOAD_UNITS > quota.dailyUnits) throw new NonRetryableError(quotaWaitMessage());
    // Starting a session does not publish a video. An orphaned empty session is safe.
    const response = await fetch(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          'X-Upload-Content-Length': String(media.size),
          'X-Upload-Content-Type': media.mime,
        },
        body: JSON.stringify({
          snippet: {
            title: post.title,
            description: post.caption,
            categoryId: '22',
          },
          status: { privacyStatus: ['unlisted', 'private'].includes(post.youtube_privacy || '') ? post.youtube_privacy : 'public', selfDeclaredMadeForKids: false },
        }),
      },
    );
    if (response.status === 403) {
      const reason = await providerReason(response.clone());
      if (/quotaExceeded|dailyLimitExceeded|uploadLimitExceeded/i.test(reason)) {
        await markQuotaExhausted(env);
        throw new NonRetryableError(quotaWaitMessage());
      }
    }
    if (!response.ok) await checked(response);
    await spendYouTubeUnits(env, UPLOAD_UNITS);
    session = response.headers.get('Location') || '';
    const url = new URL(session);
    if (
      url.protocol !== 'https:' ||
      !(url.hostname === 'www.googleapis.com' || url.hostname.endsWith('.googleapis.com'))
    )
      throw new NonRetryableError('Unexpected upload session URL.');
    t.value.session = await seal(env, session, `${post.id}:youtube-session`);
    t.value.offset = 0;
    await save(env, post.id, 'youtube', 'uploading', t.value);
  }
  // Probe before every chunk, including replay after a lost final response.
  const probe = await fetch(session, {
    method: 'PUT',
    headers: { ...headers, 'Content-Length': '0', 'Content-Range': `bytes */${media.size}` },
  });
  if (probe.status === 200 || probe.status === 201) {
    const result: any = await probe.json();
    if (!result.id) throw new ReviewError('Upload completed without a retrievable video ID.');
    return finish(result.id);
  }
  if ([404, 410].includes(probe.status)) {
    // An expired or unknown session never completed (completed sessions answer 200/201),
    // so YouTube only holds an unfinished draft. Starting a new session cannot duplicate a video.
    const restarts = (t.value.restarts || 0) + 1;
    if (restarts > YOUTUBE_MAX_SESSION_RESTARTS)
      throw new NonRetryableError('YouTube upload sessions keep expiring; try publishing again later.');
    await save(env, post.id, 'youtube', 'uploading', {
      youtubeFormat: t.value.youtubeFormat,
      restarts,
    });
    return false;
  }
  if (probe.status !== 308) await checked(probe);
  const offset = confirmedOffset(probe.headers.get('Range'));
  if (offset >= media.size) throw new Error('Waiting for YouTube completion.');
  const length = Math.min(YOUTUBE_CHUNK_BYTES, media.size - offset),
    object = await env.MEDIA.get(media.object_key, { range: { offset, length } });
  if (!object?.body) throw new NonRetryableError('Media object missing.');
  // Stream R2 straight into the upload: nothing is buffered in Worker memory. FixedLengthStream
  // makes Cloudflare send an exact Content-Length (a manual header is ignored for streams).
  const fixed = new FixedLengthStream(length);
  const piped = object.body.pipeTo(fixed.writable).catch(() => undefined);
  const response = await fetch(session, {
    method: 'PUT',
    headers: {
      ...headers,
      'Content-Type': media.mime,
      'Content-Range': `bytes ${offset}-${offset + length - 1}/${media.size}`,
    },
    body: fixed.readable,
  });
  await piped;
  if (response.status === 308) {
    t.value.offset = confirmedOffset(response.headers.get('Range'));
    await save(env, post.id, 'youtube', 'uploading', t.value);
    return false;
  }
  const result = await checked(response);
  if (!result.id) throw new ReviewError('YouTube result is missing an ID.');
  return finish(result.id);
}
/** posts.instagram_trial → Instagram's trial_params.graduation_strategy (undefined: a normal reel). */
export function instagramTrialStrategy(trial: string | null | undefined) {
  return trial === 'manual' ? 'MANUAL' : trial === 'performance' ? 'SS_PERFORMANCE' : undefined;
}
export async function createInstagram(env: Env, post: PostRow, media: MediaRow) {
  const t = await target(env, post.id, 'instagram');
  if (t.value.container || t.status === 'success') return;
  const grant = await instagramGrant(env, post.user_id, post.instagram_account);
  if (!grant.userId) throw new NonRetryableError('Instagram connection is missing an account ID.');
  // Instagram's "AI info" label (Meta, 2026-06): on the reel, image or carousel container (never on carousel children).
  const ai = post.ai_generated === 1;
  const carouselIds: string[] = JSON.parse(post.carousel_media_ids || '[]');
  if (carouselIds.length) {
    const ids = [media.id, ...carouselIds];
    const children: string[] = t.value.children || [];
    for (let index = children.length; index < ids.length; index++) {
      const result = await checked(await fetch(instagramGraph(env, `${grant.userId}/media`), {
        method: 'POST',
        headers: { Authorization: `Bearer ${grant.accessToken}` },
        body: new URLSearchParams({ image_url: await delivery(env, ids[index]), is_carousel_item: 'true' }),
      }));
      if (!result.id) throw new NonRetryableError('Instagram returned no carousel item ID.');
      children.push(result.id);
      await save(env, post.id, 'instagram', 'processing', { children });
    }
    const result = await checked(await fetch(instagramGraph(env, `${grant.userId}/media`), {
      method: 'POST',
      headers: { Authorization: `Bearer ${grant.accessToken}` },
      body: new URLSearchParams({ media_type: 'CAROUSEL', children: children.join(','), caption: `${post.caption}${post.hashtags ? `\n\n${post.hashtags}` : ''}`.slice(0, 2200), ...(ai ? { is_ai_generated: 'true' } : {}) }),
    }));
    if (!result.id) throw new NonRetryableError('Instagram returned no carousel container ID.');
    await save(env, post.id, 'instagram', 'processing', { children, container: result.id });
    return;
  }
  // Container creation itself does not publish. An orphan can expire safely.
  const caption = `${post.caption}${post.hashtags ? `\n\n${post.hashtags}` : ''}`.slice(0, 2200);
  const trial = instagramTrialStrategy(post.instagram_trial);
  if (trial && !media.mime.startsWith('video/')) throw new NonRetryableError('Only a reel (a video) can be an Instagram trial reel.');
  // A trial reel is shown to non-followers first, so it is not shared to the feed. Sent as JSON with a nested
  // trial_params object, exactly as Meta's content-publishing guide shows it.
  const request: RequestInit = trial
    ? {
        method: 'POST',
        headers: { Authorization: `Bearer ${grant.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          caption, media_type: 'REELS', video_url: await delivery(env, media.id),
          ...(post.thumbnail_media_id ? { cover_url: await delivery(env, post.thumbnail_media_id) } : {}),
          trial_params: { graduation_strategy: trial },
          ...(ai ? { is_ai_generated: true } : {}),
        }),
      }
    : {
        method: 'POST',
        headers: { Authorization: `Bearer ${grant.accessToken}` },
        body: new URLSearchParams({
          caption,
          ...(media.mime.startsWith('video/')
            ? { media_type: 'REELS', video_url: await delivery(env, media.id), share_to_feed: 'true', ...(post.thumbnail_media_id ? { cover_url: await delivery(env, post.thumbnail_media_id) } : {}) }
            : { image_url: await delivery(env, media.id) }),
          ...(ai ? { is_ai_generated: 'true' } : {}),
        }),
      };
  const result = await checked(await fetch(instagramGraph(env, `${grant.userId}/media`), request));
  if (!result.id) throw new NonRetryableError('Instagram returned no container ID.');
  await save(env, post.id, 'instagram', 'processing', { container: result.id });
}
async function instagramStatus(env: Env, post: PostRow) {
  const t = await target(env, post.id, 'instagram');
  if (t.status === 'success') return 'PUBLISHED';
  const grant = await instagramGrant(env, post.user_id, post.instagram_account);
  const result = await readInstagram(
    env,
    `${t.value.container}?fields=status_code`,
    grant.accessToken,
  );
  return String(result.status_code);
}
export async function publishInstagram(env: Env, post: PostRow) {
  const t = await target(env, post.id, 'instagram');
  if (t.status === 'success') return;
  const grant = await instagramGrant(env, post.user_id, post.instagram_account);
  if (t.status === 'sending') {
    const state = await readInstagram(
      env,
      `${t.value.container}?fields=status_code`,
      grant.accessToken,
    );
    if (state.status_code === 'PUBLISHED') {
      await save(env, post.id, 'instagram', 'success', { ...t.value, reconciled: true });
      return;
    }
    throw new ReviewError(
      'Instagram publish result is uncertain. Verify the account before publishing again.',
    );
  }
  await save(env, post.id, 'instagram', 'sending', t.value);
  const response = await fetch(instagramGraph(env, `${grant.userId}/media_publish`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${grant.accessToken}` },
    body: new URLSearchParams({ creation_id: t.value.container }),
  });
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    await save(env, post.id, 'instagram', 'failed', t.value, 'Instagram rejected publishing.');
    await checked(response);
  }
  const result = await checked(response);
  if (!result.id) throw new ReviewError('Instagram did not return a post ID.');
  await save(env, post.id, 'instagram', 'success', { ...t.value, id: result.id });
}
export async function publishFacebook(env: Env, post: PostRow, media: MediaRow) {
  const t = await target(env, post.id, 'facebook');
  if (t.status === 'success' || t.value.id) return;
  if (t.status === 'sending')
    throw new ReviewError('Facebook may have accepted this post. Verify the Page before publishing again.');
  const g = await facebookToken(env, post.user_id),
    image = media.mime.startsWith('image/'),
    url = await delivery(env, media.id);
  await save(env, post.id, 'facebook', 'sending', t.value);
  const response = await fetch(facebookGraph(env, `${g.pageId}/${image ? 'photos' : 'videos'}`), {
    method: 'POST',
    headers: { Authorization: `Bearer ${g.pageAccessToken}` },
    body: new URLSearchParams(
      image
        ? { url, caption: post.caption, published: 'true' }
        : { file_url: url, title: post.title, description: post.caption, published: 'true' },
    ),
  });
  if (response.status >= 400 && response.status < 500 && response.status !== 429) {
    await save(env, post.id, 'facebook', 'failed', t.value, 'Facebook rejected publishing.');
    await checked(response);
  }
  const result = await checked(response),
    id = result.post_id || result.id;
  if (!id) throw new ReviewError('Facebook returned no post ID.');
  await save(env, post.id, 'facebook', image ? 'success' : 'processing', {
    id,
    url: `https://www.facebook.com/${id}`,
  });
}
async function facebookStatus(env: Env, post: PostRow) {
  const t = await target(env, post.id, 'facebook');
  if (t.status === 'success') return true;
  const g = await facebookToken(env, post.user_id);
  const r = await readFacebook(env, `${t.value.id}?fields=status`, g.pageAccessToken);
  if (r.status?.video_status === 'error') throw new NonRetryableError('Facebook video processing failed.');
  if (r.status?.video_status === 'ready') {
    await save(env, post.id, 'facebook', 'success', t.value);
    return true;
  }
  return false;
}
export class PublishPost extends WorkflowEntrypoint<Env, { runId: string }> {
  async run(event: WorkflowEvent<{ runId: string }>, step: WorkflowStep) {
    const runId = event.payload.runId;
    const context = await step.do('load publishing run', async () => {
      const run = await this.env.DB.prepare('SELECT post_id,status FROM runs WHERE id=?')
        .bind(runId)
        .first<{ post_id: string; status: string }>();
      if (!run) throw new NonRetryableError('Run missing.');
      const post = await this.env.DB.prepare('SELECT * FROM posts WHERE id=?')
        .bind(run.post_id)
        .first<PostRow>();
      if (!post) throw new NonRetryableError('Post missing.');
      const media = await this.env.DB.prepare('SELECT * FROM media WHERE id=? AND user_id=?')
        .bind(post.media_id, post.user_id)
        .first<MediaRow>();
      if (!media) throw new NonRetryableError('Media missing.');
      const platforms = (
        await this.env.DB.prepare('SELECT platform FROM targets WHERE post_id=?')
          .bind(post.id)
          .all<{ platform: string }>()
      ).results.map((t) => t.platform);
      return { post, media, platforms };
    });
    // Set when the YouTube upload waits for the daily quota: the post goes back to "scheduled" for after the reset.
    let deferred = false;
    for (const platform of context.platforms) {
      const skip = await step.do(`${platform} check completion`, async () => {
        const t = await target(this.env, context.post.id, platform);
        return t.status === 'success' || t.status === 'review';
      });
      if (skip) continue;
      try {
        if (platform === 'youtube') {
          // Every chunk step probes YouTube for the confirmed offset first, so re-running a
          // step (or a whole later run) resumes the same upload and can never create a duplicate.
          let complete = false;
          let resumeRound = 0;
          const budget = Math.ceil(context.media.size / YOUTUBE_CHUNK_BYTES) * 2 + 20;
          for (let chunk = 0; chunk < budget && !complete; chunk++) {
            try {
              complete = await step.do(`youtube chunk ${chunk}`, retry, async () => {
                try {
                  return await youtubeChunk(this.env, context.post, context.media);
                } catch (error) {
                  // Retries share the exhausted budget and fail instantly; stop retrying at once.
                  if (isSubrequestLimit(error))
                    throw new NonRetryableError(
                      'Cloudflare subrequest limit reached for this run (Workers Free allows 50); the upload continues in a new run.',
                    );
                  throw error;
                }
              });
            } catch (error) {
              if (isTerminal(error) || resumeRound >= YOUTUBE_RESUME_DELAYS.length) throw error;
              await step.sleep(`youtube resume wait ${resumeRound}`, YOUTUBE_RESUME_DELAYS[resumeRound]);
              resumeRound++;
            }
          }
          if (!complete) throw new Error('YouTube upload did not finish within its chunk budget.');
        } else if (platform === 'instagram') {
          await step.do('instagram create container', retry, () =>
            createInstagram(this.env, context.post, context.media),
          );
          let ready = false;
          for (let poll = 0; poll < 120; poll++) {
            const state = await step.do(`instagram status ${poll}`, retry, () =>
              instagramStatus(this.env, context.post),
            );
            if (['FINISHED', 'PUBLISHED'].includes(state)) {
              ready = true;
              break;
            }
            if (['ERROR', 'EXPIRED'].includes(state))
              throw new NonRetryableError(`Instagram processing ${state.toLowerCase()}.`);
            await step.sleep(`instagram wait ${poll}`, '15 seconds');
          }
          if (!ready) throw new NonRetryableError('Instagram processing timed out.');
          await step.do('instagram publish', retry, () => publishInstagram(this.env, context.post));
        } else {
          await step.do('facebook publish', retry, () =>
            publishFacebook(this.env, context.post, context.media),
          );
          if (context.media.mime.startsWith('video/')) {
            let ready = false;
            for (let poll = 0; poll < 120; poll++) {
              ready = await step.do(`facebook status ${poll}`, retry, () =>
                facebookStatus(this.env, context.post),
              );
              if (ready) break;
              await step.sleep(`facebook wait ${poll}`, '15 seconds');
            }
            if (!ready) throw new ReviewError('Facebook video processing is still pending. Verify the Page.');
          }
        }
      } catch (error) {
        if (platform === 'youtube' && isQuotaWait(error)) {
          await step.do('youtube wait for daily quota', async () => {
            const at = new Date(nextQuotaReset() + 5 * 60_000).toISOString();
            const message = quotaWaitMessage();
            await this.env.DB.batch([
              this.env.DB.prepare("UPDATE targets SET status='pending',error=? WHERE post_id=? AND platform='youtube'").bind(message, context.post.id),
              this.env.DB.prepare("UPDATE posts SET status='scheduled',scheduled_for=?,last_error=?,updated_at=? WHERE id=?").bind(at, message, now(), context.post.id),
              this.env.DB.prepare('INSERT INTO attempts(id,run_id,platform,message,created_at) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(), runId, platform, message, now()),
            ]);
          });
          deferred = true;
          continue;
        }
        await step.do(`${platform} record failure`, async () => {
          const t = await target(this.env, context.post.id, platform);
          if (t.status === 'success') return;
          // YouTube resumable uploads are idempotent (one session = at most one video), so an
          // interrupted upload is retryable rather than uncertain. Meta publishes are not.
          const youtube = platform === 'youtube';
          const limit = isSubrequestLimit(error);
          const terminal = isTerminal(error) && !limit;
          const review =
            error instanceof ReviewError ||
            (!youtube && (t.status === 'sending' || !!t.value.session)) ||
            (platform === 'facebook' && !!t.value.id);
          const detail = error instanceof Error ? error.message : String(error);
          const message = review
            ? 'Provider outcome needs review; check the remote account before retrying.'
            : terminal
              ? detail
              : youtube
                ? `YouTube upload interrupted (${detail.slice(0, 200)}); it will resume from the last confirmed byte.`
                : 'Publishing failed after bounded retries. Check provider availability and reconnect if needed.';
          if (youtube && !review) t.value.autoResume = !terminal;
          await this.env.DB.batch([
            this.env.DB.prepare('UPDATE targets SET status=?,error=?,data=? WHERE post_id=? AND platform=?').bind(
              review ? 'review' : 'failed',
              message,
              JSON.stringify(t.value),
              context.post.id,
              platform,
            ),
            this.env.DB.prepare(
              'INSERT INTO attempts(id,run_id,platform,message,created_at) VALUES(?,?,?,?,?)',
            ).bind(crypto.randomUUID(), runId, platform, message, now()),
          ]);
        });
        // This instance's subrequest budget is spent: further platforms would fail instantly.
        // Leave them pending so the next run (fresh budget) publishes them.
        if (isSubrequestLimit(error)) break;
      }
    }
    if (deferred) {
      await step.do('finalize deferred run', async () => {
        await this.env.DB.prepare("UPDATE runs SET status='complete',finished_at=? WHERE id=?").bind(now(), runId).run();
      });
      return { runId };
    }
    await step.do('finalize publishing run', async () => {
      const ts = (
        await this.env.DB.prepare('SELECT * FROM targets WHERE post_id=?').bind(context.post.id).all<Target>()
      ).results;
      const successes = ts.filter((t) => t.status === 'success').length;
      await this.env.DB.batch([
        this.env.DB.prepare('UPDATE posts SET status=?,last_error=?,updated_at=? WHERE id=?').bind(
          successes === ts.length ? 'published' : successes ? 'partial' : 'failed',
          ts
            .filter((t) => t.error)
            .map((t) => `${t.platform}: ${t.error}`)
            .join(' | ') || null,
          now(),
          context.post.id,
        ),
        this.env.DB.prepare("UPDATE runs SET status='complete',finished_at=? WHERE id=?").bind(now(), runId),
      ]);
    });
    return { runId };
  }
}
