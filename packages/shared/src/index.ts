export * from './companion';
import { z } from 'zod';
export const platformSchema = z.enum(['youtube', 'instagram', 'facebook']);
export type Platform = z.infer<typeof platformSchema>;
export const videoMetadataSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  duration: z.number().positive().finite(),
});
export type VideoMetadata = z.infer<typeof videoMetadataSchema>;
export function shortsEligibility(metadata?: VideoMetadata): string | null {
  if (!metadata) return 'Video dimensions and duration could not be read. Choose a playable video to check Shorts eligibility.';
  if (metadata.width > metadata.height) return 'Shorts require a square or vertical frame. Export this video in portrait format; vertical footage inside a landscape frame does not qualify.';
  if (metadata.duration > 180) return 'Shorts must be 3 minutes or less. Trim the video before uploading as a Short.';
  return null;
}
export const instagramTrialSchema = z.enum(['manual', 'performance']);
export type InstagramTrial = z.infer<typeof instagramTrialSchema>;
export const postInput = z.object({
  title: z.string().trim().min(1).max(100),
  caption: z.string().max(5000).default(''),
  mediaId: z.string().uuid(),
  carouselMediaIds: z.array(z.string().uuid()).max(9).default([]),
  platforms: z
    .array(platformSchema)
    .min(1)
    .max(3)
    .transform((p) => [...new Set(p)]),
  action: z.enum(['draft', 'schedule', 'publish']),
  scheduledFor: z.string().datetime().optional(),
  youtubeFormat: z.enum(['video', 'short']).default('video'),
  videoMetadata: videoMetadataSchema.optional(),
  hashtags: z.string().max(1000).default(''),
  thumbnailMediaId: z.string().uuid().nullable().optional(),
  thumbnailText: z.string().max(100).optional(),
  thumbnailIdeas: z.string().max(1000).optional(),
  /** Instagram account to publish to: its Instagram user ID, @username or profile URL. Omit for the default account. */
  instagramAccount: z.string().trim().max(300).nullable().optional(),
  /**
   * Post an Instagram reel as a trial reel (shown to non-followers first). 'manual': the owner shares it to followers
   * from the Instagram app; 'performance': Instagram shares it when it does well. null or omitted: a normal reel.
   */
  instagramTrial: instagramTrialSchema.nullable().optional(),
  /**
   * Instagram's "AI info" label: true marks the post as made with AI (is_ai_generated on the container; Meta, 2026-06).
   * Omitted on an edit: keeps what the post had. false or null: not marked.
   */
  aiGenerated: z.boolean().nullable().optional(),
  /** YouTube channel to publish to: its channel ID (UC…) or @handle. Omit for the default channel. */
  youtubeChannel: z.string().trim().max(300).nullable().optional(),
  /** Who can watch the YouTube video. Omitted: public. */
  youtubePrivacy: z.enum(['public', 'unlisted', 'private']).optional(),
});
export const thumbnailPeopleOptions = {
  auto: 'Automatic', indian: 'Indian', western: 'Western', african: 'African', chinese: 'Chinese',
  east_asian: 'East Asian', southeast_asian: 'Southeast Asian', middle_eastern: 'Middle Eastern', latino: 'Latino / Latina', diverse: 'Diverse mix', none: 'No people',
} as const;
export const thumbnailPeopleSchema = z.enum(['auto', 'indian', 'western', 'african', 'chinese', 'east_asian', 'southeast_asian', 'middle_eastern', 'latino', 'diverse', 'none']);
// Gemini image capabilities: https://ai.google.dev/gemini-api/docs/image-generation
export const thumbnailModelSchema = z.enum(['gemini:gemini-3.1-flash-image', 'gemini:gemini-3-pro-image', 'gemini:gemini-3.1-flash-lite-image', 'gemini:gemini-2.5-flash-image', 'openai:gpt-image-2.5-flare', 'openai:gpt-image-2.5-sunburst']);
export type ThumbnailModel = z.infer<typeof thumbnailModelSchema>;
export function thumbnailIs1KOnly(model: string) {
  return model === 'gemini:gemini-2.5-flash-image' || model === 'gemini:gemini-3.1-flash-lite-image';
}
export const settingsInput = z.object({
  youtube: z.boolean(),
  instagram: z.boolean(),
  facebook: z.boolean(),
  notify: z.boolean(),
  confirm: z.boolean(),
  schedulerEnabled: z.boolean().default(true),
  thumbnailPeople: thumbnailPeopleSchema.default('auto'),
  geminiApiKey: z.string().trim().min(10).max(500).nullable().optional(),
  openaiApiKey: z.string().trim().min(10).max(500).nullable().optional(),
  aiRoutes: z.object({
    metadata: z.enum(['gemini:gemini-3.8-flash', 'gemini:gemini-2.5-flash']),
    hashtags: z.enum(['gemini:gemini-3.8-flash', 'gemini:gemini-2.5-flash', 'openai:gpt-5-mini', 'openai:gpt-4.1-mini', 'codex:local', 'antigravity:local']),
    thumbnailCopy: z.enum(['gemini:gemini-3.8-flash', 'gemini:gemini-2.5-flash', 'openai:gpt-5-mini', 'openai:gpt-4.1-mini', 'codex:local', 'antigravity:local']),
    thumbnail: thumbnailModelSchema,
    thumbnailResolution: z.enum(['1K', '2K', '4K']),
  }).default({
    metadata: 'gemini:gemini-3.8-flash',
    hashtags: 'gemini:gemini-3.8-flash',
    thumbnailCopy: 'gemini:gemini-3.8-flash',
    thumbnail: 'gemini:gemini-3.1-flash-image',
    thumbnailResolution: '1K',
  }),
  contentLanguage: z.object({
    mode: z.enum(['english', 'malayalam', 'malayalam_english', 'custom']),
    custom: z.string().trim().max(120).default(''),
  }).refine((value) => value.mode !== 'custom' || value.custom.length > 0, {
    message: 'Enter a custom language or language mix.', path: ['custom'],
  }).default({ mode: 'english', custom: '' }),
});
export const defaultSettings = {
  youtube: true,
  instagram: true,
  facebook: true,
  notify: true,
  confirm: true,
  schedulerEnabled: true,
  thumbnailPeople: 'auto' as const,
  aiRoutes: {
    metadata: 'gemini:gemini-3.8-flash' as const,
    hashtags: 'gemini:gemini-3.8-flash' as const,
    thumbnailCopy: 'gemini:gemini-3.8-flash' as const,
    thumbnail: 'gemini:gemini-3.1-flash-image' as const,
    thumbnailResolution: '1K' as const,
  },
  contentLanguage: { mode: 'english' as const, custom: '' },
};
export const uploadInput = z.object({
  name: z.string().min(1).max(255),
  type: z.enum(['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'video/webm']),
  size: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 ** 3),
});
export const PART_SIZE = 8 * 1024 ** 2;
