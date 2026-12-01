-- Shared forums become featured Global forums: one forum type (Global), and `is_shared` now means
-- "featured: also listed inside every space". Merges the one exact duplicate: the Shared
-- "Mental Health & Wellbeing" folds into the older Global "Mental Health", which takes the new
-- name. Safe to run again: it does nothing once the Shared row is gone.

COMMENT ON COLUMN "forums"."is_shared" IS 'Featured: a Global forum also listed inside every space';

DO $$
DECLARE
  kept   UUID;
  merged UUID;
  merged_description TEXT;
  merged_sort INTEGER;
BEGIN
  SELECT "id" INTO kept FROM "forums"
   WHERE "is_global" AND NOT "is_shared" AND NOT "is_other_topics"
     AND "company_name" IS NULL AND "deleted_at" IS NULL
     AND lower("name") = 'mental health'
   ORDER BY "created_at" LIMIT 1;

  SELECT "id", "description", "sort_order" INTO merged, merged_description, merged_sort FROM "forums"
   WHERE "is_shared" AND "deleted_at" IS NULL
     AND lower("name") = 'mental health & wellbeing'
   ORDER BY "created_at" LIMIT 1;

  IF kept IS NULL OR merged IS NULL THEN
    RAISE NOTICE 'Mental health forums already merged or not found; nothing to do';
    RETURN;
  END IF;

  UPDATE "forum_topics" SET "forum_id" = kept WHERE "forum_id" = merged;

  INSERT INTO "forum_members" ("id", "forum_id", "user_id", "joined_at")
  SELECT gen_random_uuid(), kept, "user_id", "joined_at" FROM "forum_members" WHERE "forum_id" = merged
  ON CONFLICT ("forum_id", "user_id") DO NOTHING;
  DELETE FROM "forum_members" WHERE "forum_id" = merged;

  -- Soft-delete the merged row first so the kept row can take its name.
  UPDATE "forums" SET "deleted_at" = now(), "updated_at" = now() WHERE "id" = merged;

  UPDATE "forums" SET
    "name"         = 'Mental Health & Wellbeing',
    "description"  = coalesce(nullif(merged_description, ''), "description"),
    "is_shared"    = true,
    "sort_order"   = merged_sort,
    "topic_count"  = (SELECT count(*) FROM "forum_topics" t
                       WHERE t."forum_id" = kept AND coalesce(t."is_deleted", false) = false),
    "member_count" = (SELECT count(*) FROM "forum_members" m WHERE m."forum_id" = kept),
    "updated_at"   = now()
  WHERE "id" = kept;
END $$;
