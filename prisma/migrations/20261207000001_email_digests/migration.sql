-- Daily digest emails: one row per member per day. The row is claimed before sending so a
-- member never gets two digests in a day, and it records which items went out so they
-- aren't repeated. Additive only.

CREATE TABLE IF NOT EXISTS "email_digests" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "user_id"     UUID NOT NULL,
  "digest_date" DATE NOT NULL,
  "status"      VARCHAR(12) NOT NULL DEFAULT 'claimed',
  "item_ids"    JSONB NOT NULL DEFAULT '[]',
  "error"       TEXT,
  "created_at"  TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "sent_at"     TIMESTAMPTZ(3),
  CONSTRAINT "email_digests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "email_digests_user_day_key" UNIQUE ("user_id", "digest_date"),
  CONSTRAINT "email_digests_status_chk" CHECK ("status" IN ('claimed', 'sent', 'skipped', 'failed'))
);
CREATE INDEX IF NOT EXISTS "email_digests_date_idx" ON "email_digests" ("digest_date" DESC);
