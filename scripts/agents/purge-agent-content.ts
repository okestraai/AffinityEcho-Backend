/**
 * Removes what the beta activity agents created, using their action log (content itself is not
 * marked). Soft-deletes, so it can be checked first. Dry run by default.
 *
 *   npx dotenv -e <env file> -- ts-node scripts/agents/purge-agent-content.ts           # counts only
 *   npx dotenv -e <env file> -- ts-node scripts/agents/purge-agent-content.ts --apply   # soft-delete
 */
import { Client } from 'pg';

const APPLY = process.argv.includes('--apply');

// How each kind of created content is taken down.
const TAKE_DOWN: Record<string, string> = {
  topic: `UPDATE forum_topics SET is_deleted = true, deleted_at = now() WHERE id = ANY($1) AND NOT coalesce(is_deleted, false)`,
  topic_comment: `UPDATE forum_comments SET is_deleted = true, deleted_at = now() WHERE id = ANY($1) AND NOT coalesce(is_deleted, false)`,
  nook: `UPDATE nooks SET is_active = false, deleted_at = now() WHERE id = ANY($1) AND deleted_at IS NULL`,
  nook_message: `UPDATE nook_messages SET is_deleted = true, deleted_at = now() WHERE id = ANY($1) AND NOT coalesce(is_deleted, false)`,
  nook_comment: `UPDATE nook_messages SET is_deleted = true, deleted_at = now() WHERE id = ANY($1) AND NOT coalesce(is_deleted, false)`,
  post: `UPDATE feed_posts SET is_archived = true, updated_at = now() WHERE id = ANY($1) AND NOT is_archived`,
  post_comment: `UPDATE feed_comments SET is_deleted = true, deleted_at = now() WHERE id = ANY($1) AND NOT coalesce(is_deleted, false)`,
};

async function main() {
  const db = new Client({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER,
    password: process.env.PG_PASSWORD, database: process.env.PG_DATABASE, ssl: { rejectUnauthorized: false },
  });
  await db.connect();
  const { rows } = await db.query(
    `SELECT created_type, array_agg(created_id) AS ids FROM agent_actions
      WHERE status = 'done' AND created_id IS NOT NULL GROUP BY created_type`,
  );
  for (const r of rows) {
    const sql = TAKE_DOWN[r.created_type];
    if (!sql) {
      console.log(`${r.created_type}: ${r.ids.length} (no clean-up rule, left alone)`);
      continue;
    }
    if (!APPLY) {
      console.log(`${r.created_type}: ${r.ids.length} would be removed`);
      continue;
    }
    const res = await db.query(sql, [r.ids]);
    console.log(`${r.created_type}: ${res.rowCount} removed`);
  }
  if (!APPLY) console.log('Dry run. Add --apply to remove them.');
  await db.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
