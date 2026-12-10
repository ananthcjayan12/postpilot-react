-- Several YouTube channels per workspace (one per clinic/customer), like Instagram channels. Extra channels are stored
-- as credentials 'google:<channel id>' and accounts 'youtube:<channel id>'. A post may name its channel; NULL keeps the
-- default ('google' / 'youtube'). youtube_privacy: 'public' (default), 'unlisted' or 'private'.
ALTER TABLE posts ADD COLUMN youtube_channel TEXT;
ALTER TABLE posts ADD COLUMN youtube_privacy TEXT;
-- The YouTube Data API daily quota is per Google project (shared by every channel) and resets at midnight Pacific time.
-- youtube_usage: units PostPilot spent per Pacific day. app_config: small settings such as the project's daily units.
CREATE TABLE youtube_usage (day TEXT PRIMARY KEY, units INTEGER NOT NULL DEFAULT 0);
CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- YouTube stats read on demand (cheap: 1 unit per 50 videos), cached for a while.
CREATE TABLE yt_stats (user_id TEXT NOT NULL, key TEXT NOT NULL, data TEXT NOT NULL, fetched_at INTEGER NOT NULL, PRIMARY KEY (user_id, key));
-- One row per channel per day: subscribers and total views, for "this week" growth.
CREATE TABLE yt_channel_days (user_id TEXT NOT NULL, channel_id TEXT NOT NULL, day TEXT NOT NULL, subscribers INTEGER, views INTEGER, PRIMARY KEY (user_id, channel_id, day));
