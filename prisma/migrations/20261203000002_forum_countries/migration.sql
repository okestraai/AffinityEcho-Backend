-- Global forums can be limited to some countries (ISO 3166 alpha-2, uppercase). An empty list
-- means every country. Space forums and Other topics are never limited. Additive only.

ALTER TABLE "forums"
  ADD COLUMN IF NOT EXISTS "allowed_countries" TEXT[] NOT NULL DEFAULT '{}';

DO $$ BEGIN
  ALTER TABLE "forums" ADD CONSTRAINT "forums_allowed_countries_global_chk"
    CHECK ("allowed_countries" = '{}' OR ("is_global" AND NOT "is_other_topics"));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMENT ON COLUMN "forums"."allowed_countries" IS 'Countries that can see this Global forum; empty means all';
