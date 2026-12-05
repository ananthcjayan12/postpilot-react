import type { Env } from './env';
import { AppError } from './lib';

/**
 * Instagram channels: one workspace can publish to several Instagram Professional accounts
 * (for example one per clinic). The main "Connect Instagram" connection is stored as provider
 * `instagram` and is the default. Every extra account is stored as `instagram:<instagram user id>`
 * in both `credentials` and `accounts`. A post names its account in `posts.instagram_account`.
 */
export type InstagramChannel = {
  accountId: string;
  username?: string;
  displayName: string;
  connectedAt?: string;
  isDefault: boolean;
};

export const channelProvider = (accountId: string) => `instagram:${accountId}`;

/** "@Name", "name", or "https://www.instagram.com/name/?utm=…" → "name". Numeric IDs pass through. */
export function normalizeInstagramHandle(value: string) {
  let text = value.trim();
  const url = text.match(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)/i);
  if (url) text = url[1];
  return text.replace(/^@/, '').trim().toLowerCase();
}

export async function listInstagramChannels(env: Env, user: string): Promise<InstagramChannel[]> {
  const [accounts, credentials] = await Promise.all([
    env.DB.prepare("SELECT platform,data FROM accounts WHERE user_id=? AND (platform='instagram' OR platform LIKE 'instagram:%')")
      .bind(user)
      .all<{ platform: string; data: string }>(),
    env.DB.prepare("SELECT provider FROM credentials WHERE user_id=? AND (provider='instagram' OR provider LIKE 'instagram:%')")
      .bind(user)
      .all<{ provider: string }>(),
  ]);
  const connected = new Set(credentials.results.map((row) => row.provider));
  const channels: InstagramChannel[] = [];
  // The default first, so it wins when the same account is also connected as an extra channel.
  const rows = [...accounts.results].sort((a, b) => Number(b.platform === 'instagram') - Number(a.platform === 'instagram'));
  for (const row of rows) {
    if (!connected.has(row.platform)) continue;
    const data = JSON.parse(row.data || '{}');
    const accountId = String(data.accountId || '');
    if (!accountId || channels.some((channel) => channel.accountId === accountId)) continue;
    channels.push({
      accountId,
      username: data.username || (typeof data.displayName === 'string' && data.displayName.startsWith('@') ? data.displayName.slice(1) : undefined),
      displayName: data.displayName || 'Instagram',
      connectedAt: data.connectedAt,
      isDefault: row.platform === 'instagram',
    });
  }
  return channels;
}

/** Find a connected Instagram account by its ID, @username or profile URL. */
export async function resolveInstagramChannel(env: Env, user: string, value: string) {
  const wanted = normalizeInstagramHandle(value);
  if (!wanted) throw new AppError('Name the Instagram account to publish to.');
  const channels = await listInstagramChannels(env, user);
  const channel = channels.find(
    (item) => item.accountId === wanted || item.username?.toLowerCase() === wanted,
  );
  if (!channel)
    throw new AppError(
      `Instagram account @${wanted} is not connected. Add it in PostPilot under Accounts → Add Instagram account.`,
    );
  return channel;
}

/** The credential provider that holds the token for a post's Instagram account. */
export async function instagramProviderFor(env: Env, user: string, accountId?: string | null) {
  if (!accountId) return 'instagram';
  const extra = await env.DB.prepare('SELECT 1 FROM credentials WHERE user_id=? AND provider=?')
    .bind(user, channelProvider(accountId))
    .first();
  if (extra) return channelProvider(accountId);
  const main = await env.DB.prepare("SELECT data FROM accounts WHERE user_id=? AND platform='instagram'")
    .bind(user)
    .first<{ data: string }>();
  if (main && String(JSON.parse(main.data || '{}').accountId || '') === accountId) return 'instagram';
  return null;
}
