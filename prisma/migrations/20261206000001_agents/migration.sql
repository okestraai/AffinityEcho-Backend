-- Beta activity agents: an orchestrator and five worker agents post, comment and react through the
-- seeded test accounts, using the public API like any member. Content itself is not marked; this
-- log records what the agents did (quotas, retries, run reports, and optional clean-up before
-- launch). Additive only.

CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id"          UUID NOT NULL DEFAULT gen_random_uuid(),
  "trigger"     VARCHAR(12) NOT NULL DEFAULT 'schedule',
  "dry_run"     BOOLEAN NOT NULL DEFAULT false,
  "status"      VARCHAR(12) NOT NULL DEFAULT 'running',
  "plan"        JSONB NOT NULL DEFAULT '{}',
  "errors"      TEXT[] NOT NULL DEFAULT '{}',
  "started_at"  TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "finished_at" TIMESTAMPTZ(3),
  CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_runs_trigger_chk" CHECK ("trigger" IN ('schedule', 'manual')),
  CONSTRAINT "agent_runs_status_chk" CHECK ("status" IN ('running', 'done', 'failed', 'stopped'))
);
CREATE INDEX IF NOT EXISTS "agent_runs_started_idx" ON "agent_runs" ("started_at" DESC);

CREATE TABLE IF NOT EXISTS "agent_actions" (
  "id"           UUID NOT NULL DEFAULT gen_random_uuid(),
  "run_id"       UUID REFERENCES "agent_runs"("id") ON DELETE SET NULL,
  "agent"        VARCHAR(16) NOT NULL,
  "action"       VARCHAR(32) NOT NULL,
  "persona_id"   UUID,
  "target_type"  VARCHAR(24),
  "target_id"    UUID,
  "created_type" VARCHAR(24),
  "created_id"   UUID,
  "status"       VARCHAR(10) NOT NULL,
  "error"        TEXT,
  "preview"      TEXT,
  "created_at"   TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "agent_actions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_actions_status_chk" CHECK ("status" IN ('done', 'failed', 'skipped', 'dry_run'))
);
CREATE INDEX IF NOT EXISTS "agent_actions_run_idx" ON "agent_actions" ("run_id", "created_at");
CREATE INDEX IF NOT EXISTS "agent_actions_persona_day_idx" ON "agent_actions" ("persona_id", "created_at");
CREATE INDEX IF NOT EXISTS "agent_actions_target_idx" ON "agent_actions" ("target_id");

-- A short, stable writing voice per test account, so each one sounds like the same person.
CREATE TABLE IF NOT EXISTS "agent_personas" (
  "user_id"    UUID NOT NULL,
  "voice_card" TEXT NOT NULL,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  CONSTRAINT "agent_personas_pkey" PRIMARY KEY ("user_id")
);

INSERT INTO "system_settings" ("key", "value", "updated_at")
VALUES ('agents', '{"enabled": false}'::jsonb, now())
ON CONFLICT ("key") DO NOTHING;
