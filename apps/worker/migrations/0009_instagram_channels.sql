-- Several Instagram accounts ("channels") per workspace. Extra accounts are stored as
-- credentials/accounts rows with provider/platform 'instagram:<instagram user id>'.
-- A post may name the Instagram account it publishes to; NULL keeps the default account.
ALTER TABLE posts ADD COLUMN instagram_account TEXT;
ALTER TABLE posts ADD COLUMN instagram_username TEXT;
