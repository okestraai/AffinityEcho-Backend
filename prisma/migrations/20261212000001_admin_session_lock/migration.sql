-- Last use of the admin area; it locks after the admin session timeout with no use.
ALTER TABLE "user_profiles" ADD COLUMN IF NOT EXISTS "admin_active_at" TIMESTAMPTZ;

-- Admins signed in today keep the admin area open when this ships.
UPDATE "user_profiles" SET "admin_active_at" = now() WHERE "role" IN ('admin', 'super_admin');
