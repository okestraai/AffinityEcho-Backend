-- The digest subject, its angle and who wrote it (the Copywriter agent or the template).
ALTER TABLE email_digests ADD COLUMN IF NOT EXISTS subject text;
ALTER TABLE email_digests ADD COLUMN IF NOT EXISTS angle text;
ALTER TABLE email_digests ADD COLUMN IF NOT EXISTS copy_source text;
