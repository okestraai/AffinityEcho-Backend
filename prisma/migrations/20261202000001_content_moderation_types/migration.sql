-- Admin hide/restore and the AI editorial job write these content types, which the old check refused.
ALTER TABLE content_moderation DROP CONSTRAINT IF EXISTS content_moderation_content_type_check;
ALTER TABLE content_moderation ADD CONSTRAINT content_moderation_content_type_check
  CHECK (content_type IN ('post', 'comment', 'nook_message', 'feed_post', 'feed_comment', 'forum_topic', 'forum_comment', 'nook', 'referral_post', 'referral_comment'));
