-- Content geofencing: where each piece of content was posted from, so admins can limit whose
-- content members see by region or country. origin_profile_country is the author's profile
-- country when posting (falling back to their IP country); origin_ip_country is the request's
-- IP country. Existing content is placed by its author's country; its IP origin stays unknown.
-- Additive, safe to run again.

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['forum_topics', 'nooks', 'feed_posts', 'events', 'referral_posts'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS "origin_profile_country" CHAR(2)', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS "origin_ip_country" CHAR(2)', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I ("origin_profile_country")', t || '_origin_profile_idx', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I ("origin_ip_country")', t || '_origin_ip_idx', t);
  END LOOP;
END $$;

-- New content: the app sets origin_ip_country from the request; the author's profile country is
-- filled in here (falling back to the request's IP country, then their last IP country).
-- TG_ARGV[0] names the table's author column.
CREATE OR REPLACE FUNCTION "set_content_origin"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  author UUID;
  profile_country TEXT;
  last_ip TEXT;
BEGIN
  IF NEW."origin_profile_country" IS NULL THEN
    EXECUTE format('SELECT ($1).%I', TG_ARGV[0]) INTO author USING NEW;
    IF author IS NOT NULL THEN
      SELECT p."country_code", p."last_ip_country" INTO profile_country, last_ip
        FROM "user_profiles" p WHERE p."id" = author;
    END IF;
    NEW."origin_profile_country" := upper(coalesce(profile_country, NEW."origin_ip_country", last_ip));
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS "forum_topics_origin" ON "forum_topics";
CREATE TRIGGER "forum_topics_origin" BEFORE INSERT ON "forum_topics"
  FOR EACH ROW EXECUTE FUNCTION "set_content_origin"('user_id');
DROP TRIGGER IF EXISTS "nooks_origin" ON "nooks";
CREATE TRIGGER "nooks_origin" BEFORE INSERT ON "nooks"
  FOR EACH ROW EXECUTE FUNCTION "set_content_origin"('creator_id');
DROP TRIGGER IF EXISTS "feed_posts_origin" ON "feed_posts";
CREATE TRIGGER "feed_posts_origin" BEFORE INSERT ON "feed_posts"
  FOR EACH ROW EXECUTE FUNCTION "set_content_origin"('user_id');
DROP TRIGGER IF EXISTS "events_origin" ON "events";
CREATE TRIGGER "events_origin" BEFORE INSERT ON "events"
  FOR EACH ROW EXECUTE FUNCTION "set_content_origin"('host_id');
DROP TRIGGER IF EXISTS "referral_posts_origin" ON "referral_posts";
CREATE TRIGGER "referral_posts_origin" BEFORE INSERT ON "referral_posts"
  FOR EACH ROW EXECUTE FUNCTION "set_content_origin"('user_id');

-- Backfill from the author's profile country, or their last IP country.
UPDATE "forum_topics" c SET "origin_profile_country" = upper(coalesce(p."country_code", p."last_ip_country"))
  FROM "user_profiles" p
 WHERE p."id" = c."user_id" AND c."origin_profile_country" IS NULL
   AND coalesce(p."country_code", p."last_ip_country") IS NOT NULL;

UPDATE "nooks" c SET "origin_profile_country" = upper(coalesce(p."country_code", p."last_ip_country"))
  FROM "user_profiles" p
 WHERE p."id" = c."creator_id" AND c."origin_profile_country" IS NULL
   AND coalesce(p."country_code", p."last_ip_country") IS NOT NULL;

UPDATE "feed_posts" c SET "origin_profile_country" = upper(coalesce(p."country_code", p."last_ip_country"))
  FROM "user_profiles" p
 WHERE p."id" = c."user_id" AND c."origin_profile_country" IS NULL
   AND coalesce(p."country_code", p."last_ip_country") IS NOT NULL;

UPDATE "events" c SET "origin_profile_country" = upper(coalesce(p."country_code", p."last_ip_country"))
  FROM "user_profiles" p
 WHERE p."id" = c."host_id" AND c."origin_profile_country" IS NULL
   AND coalesce(p."country_code", p."last_ip_country") IS NOT NULL;

UPDATE "referral_posts" c SET "origin_profile_country" = upper(coalesce(p."country_code", p."last_ip_country"))
  FROM "user_profiles" p
 WHERE p."id" = c."user_id" AND c."origin_profile_country" IS NULL
   AND coalesce(p."country_code", p."last_ip_country") IS NOT NULL;
