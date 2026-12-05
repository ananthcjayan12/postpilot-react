-- Connecting without a PostPilot session (from another app such as PractiReel).
-- connect_links: one-time links an API key holder makes so someone can connect an Instagram channel.
-- key_grants: one-time codes from "Allow <app>" that the app exchanges for an API key.
ALTER TABLE oauth_states ADD COLUMN return_to TEXT;
CREATE TABLE connect_links (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), kind TEXT NOT NULL, return_to TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE key_grants (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, redirect_uri TEXT NOT NULL, expires_at INTEGER NOT NULL);
