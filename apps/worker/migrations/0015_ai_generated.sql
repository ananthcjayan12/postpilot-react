-- Instagram's AI info label (is_ai_generated on the media container): 1 = the post was made with AI; NULL/0 = not marked.
ALTER TABLE posts ADD COLUMN ai_generated INTEGER;
