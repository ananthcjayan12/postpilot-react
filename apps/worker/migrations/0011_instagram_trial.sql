-- Instagram trial reels (shown to non-followers first): 'manual' or 'performance'; NULL is a normal reel.
ALTER TABLE posts ADD COLUMN instagram_trial TEXT;
