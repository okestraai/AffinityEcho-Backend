-- Admin geofencing by region (continent) or country, using the profile country, the IP location
-- or either. Defaults keep today's behaviour: IP location off, no section rules, and forums
-- decided by the profile country. Additive only.

-- The country (never the IP) of each member's latest request, for places without a request.
ALTER TABLE "user_profiles"
  ADD COLUMN IF NOT EXISTS "last_ip_country" CHAR(2),
  ADD COLUMN IF NOT EXISTS "last_ip_country_at" TIMESTAMPTZ(3);

-- A Global forum's geofence is region-level or country-level, never both.
ALTER TABLE "forums"
  ADD COLUMN IF NOT EXISTS "allowed_regions" TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "geo_source" VARCHAR(10) NOT NULL DEFAULT 'profile';

DO $$ BEGIN
  ALTER TABLE "forums" ADD CONSTRAINT "forums_geo_source_chk"
    CHECK ("geo_source" IN ('profile', 'ip', 'either'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "forums" ADD CONSTRAINT "forums_geofence_one_level_chk"
    CHECK ("allowed_regions" = '{}' OR "allowed_countries" = '{}');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "forums" ADD CONSTRAINT "forums_allowed_regions_global_chk"
    CHECK ("allowed_regions" = '{}' OR ("is_global" AND NOT "is_other_topics"));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN "forums"."allowed_regions" IS 'Continents (AF AN AS EU NA OC SA) that can see this Global forum; empty means all';
COMMENT ON COLUMN "forums"."geo_source" IS 'Which location decides: profile country, IP location, or either';

-- Section rules start empty and IP location starts off.
INSERT INTO "system_settings" ("key", "value", "updated_at")
VALUES ('geofence', '{"ip_enabled": false, "rules": []}'::jsonb, now())
ON CONFLICT ("key") DO NOTHING;
