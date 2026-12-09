-- Instagram stats (needs the instagram_business_manage_insights permission). Pulled a little at a time by the cron.
-- ig_media: every post on a connected account, with its latest numbers and when to read them again.
CREATE TABLE ig_media (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL, media_id TEXT NOT NULL,
  media_type TEXT, permalink TEXT, shortcode TEXT, thumbnail_url TEXT, posted_at TEXT,
  like_count INTEGER, comments_count INTEGER,
  metrics TEXT, metrics_error TEXT, fetched_at TEXT, next_fetch_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, account_id, media_id)
);
CREATE INDEX ig_media_due ON ig_media(next_fetch_at);
-- ig_media_snapshots: the numbers each time they were read, so growth over a post's first days can be compared.
CREATE TABLE ig_media_snapshots (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL, media_id TEXT NOT NULL,
  fetched_at TEXT NOT NULL, age_hours INTEGER NOT NULL, metrics TEXT NOT NULL,
  PRIMARY KEY (user_id, account_id, media_id, fetched_at)
);
-- ig_account_days: one row per account per day: followers (read that day) and account insights for that day.
CREATE TABLE ig_account_days (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL, day TEXT NOT NULL,
  followers_count INTEGER, media_count INTEGER, metrics TEXT, metrics_error TEXT, fetched_at TEXT,
  PRIMARY KEY (user_id, account_id, day)
);
-- ig_stats_state: per account, when the post list and the daily numbers were last read, and the last error.
CREATE TABLE ig_stats_state (
  user_id TEXT NOT NULL, account_id TEXT NOT NULL,
  listed_at INTEGER NOT NULL DEFAULT 0, day_done TEXT, error TEXT, retry_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, account_id)
);
