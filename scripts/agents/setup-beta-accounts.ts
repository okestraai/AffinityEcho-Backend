/**
 * One-off setup for the beta activity agents. Safe to run again.
 *
 *   npx dotenv -e <env file> -- ts-node scripts/agents/setup-beta-accounts.ts [--dry-run]
 *     [--grow-to 300] [--students 20] [--student-share 0.2] [--backup-dir ../backups]
 *
 * 1. Backs up the seeded accounts' ids and the settings it changes.
 * 2. Marks ~N existing seeded accounts as students (with a school), keeping their company.
 * 3. Grows the seeded accounts to the target count: each new account copies a random existing
 *    seeded profile (company, settings, encrypted demographics) and gets its own identity
 *    (username, name, bio, role, mentorship text) written by the LLM. ~20% are students.
 * 4. Turns email notifications off for every seeded account (in-app and push stay on).
 * 5. Freezes today's non-seed, non-admin accounts as the testers agents may engage.
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import { EncryptionUtil } from '../../src/common/utils/encryption.util';
import { AgentsLlmClient } from '../../src/modules/agents/agents-llm.client';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const DRY = flag('dry-run');
const GROW_TO = Number(opt('grow-to', '300'));
const EXISTING_STUDENTS = Number(opt('students', '20'));
const STUDENT_SHARE = Number(opt('student-share', '0.2'));
const BACKUP_DIR = opt('backup-dir', path.resolve(__dirname, '../../../backups'));

const config = { get: (k: string) => process.env[k] } as any;
const encryption = new EncryptionUtil(config);
const llm = new AgentsLlmClient(config);

const SCHOOLS = [
  'Arizona State University', 'University of Michigan', 'Georgia State University', 'University of Texas at Austin',
  'Ohio State University', 'Howard University', 'University of California, Berkeley', 'New York University',
  'University of Florida', 'Rutgers University', 'Spelman College', 'Purdue University',
  'University of Washington', 'Morehouse College', 'Texas A&M University', 'Miami Dade College',
  'Columbia University', 'University of Illinois Urbana-Champaign', 'Penn State University', 'Santa Monica College',
];
const AVATARS = ['🌻', '🌊', '🦋', '🌙', '⭐', '🍀', '🔥', '🌈', '🪴', '🎧', '📚', '☕', '🧩', '🌿', '🕊️', '🎨'];
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

// Counters a new account starts without.
const RESET = {
  reputation_score: 0, total_posts: 0, total_comments: 0, helpful_votes_received: 0,
  mentorship_sessions_completed: 0, successful_referrals: 0, badges: [],
};

async function main() {
  const db = new Client({
    host: process.env.PG_HOST, port: Number(process.env.PG_PORT || 5432), user: process.env.PG_USER,
    password: process.env.PG_PASSWORD, database: process.env.PG_DATABASE, ssl: { rejectUnauthorized: false },
  });
  await db.connect();
  const seeds = (await db.query(`SELECT * FROM user_profiles WHERE email LIKE '%+seed%' AND NOT is_deleted ORDER BY created_at`)).rows;
  if (!seeds.length) throw new Error('No seeded accounts found');
  console.log(`${DRY ? '[dry run] ' : ''}seeded accounts: ${seeds.length}`);

  // 1. Backup.
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const settingsRow = (await db.query(`SELECT value FROM system_settings WHERE key = 'agents'`)).rows[0];
  const backup = path.join(BACKUP_DIR, `beta_accounts_before_setup_${Date.now()}.json`);
  fs.writeFileSync(backup, JSON.stringify({
    seeds: seeds.map((s) => ({ id: s.id, is_student: s.is_student, email_notifications: s.email_notifications })),
    agents_settings: settingsRow?.value ?? null,
  }, null, 1));
  console.log(`backup: ${backup}`);

  // 2. Existing seeds as students.
  const students = seeds.filter((s) => s.is_student).length;
  const toConvert = seeds.filter((s) => !s.is_student).sort(() => Math.random() - 0.5).slice(0, Math.max(0, EXISTING_STUDENTS - students));
  console.log(`existing seeds to mark as students: ${toConvert.length}`);
  if (!DRY) {
    for (const s of toConvert) {
      await db.query(
        `UPDATE user_profiles SET is_student = true, school_encrypted = $2,
                expected_grad_year = $3, updated_at = now() WHERE id = $1`,
        [s.id, encryption.encrypt(pick(SCHOOLS)), new Date().getFullYear() + 1 + Math.floor(Math.random() * 3)],
      );
    }
  }

  // 3. Grow to the target count.
  const missing = Math.max(0, GROW_TO - seeds.length);
  console.log(`new seeded accounts to create: ${missing}`);
  const usernames = new Set((await db.query(`SELECT lower(username) AS u FROM user_profiles`)).rows.map((r) => r.u));
  const localPart = String(seeds[0].email).split('+')[0];
  const domain = String(seeds[0].email).split('@')[1];
  let nextN = Math.max(0, ...seeds.map((s) => Number(String(s.email).match(/\+seed(\d+)@/)?.[1] ?? 0))) + 1;
  let created = 0;
  while (created < missing) {
    const batch = Math.min(10, missing - created);
    let people: any[] = [];
    try {
      const out = await llm.json<{ people: any[] }>(
        'You invent realistic, diverse but fictional members of an anonymous US peer-support community. Reply with JSON only.',
        `Create ${batch} different fictional people. Mix ages, backgrounds, life stages and interests (work, family, wellbeing, identity, money, studies).
JSON: {"people": [{"first_name": "...", "last_name": "...", "handle": "lowercase letters only, 4-10 chars", "bio": "1-2 sentences in first person", "job_title": "...", "location": "US city, state", "skills": ["3 short skills"], "mentor_bio": "1 sentence", "mentee_goal": "1 sentence"}]}`,
        { maxTokens: 2500, temperature: 1 },
      );
      people = Array.isArray(out?.people) ? out.people : [];
    } catch (error) {
      console.warn(`LLM batch failed, retrying: ${String(error)}`);
      continue;
    }
    for (const p of people.slice(0, batch)) {
      const template = pick(seeds);
      let base = String(p.handle ?? '').toLowerCase().replace(/[^a-z]/g, '').slice(0, 10) || 'member';
      let username = `${base}${10 + Math.floor(Math.random() * 990)}`;
      while (usernames.has(username)) username = `${base}${10 + Math.floor(Math.random() * 9990)}`;
      usernames.add(username);
      const isStudent = Math.random() < STUDENT_SHARE;
      const createdAt = new Date(Date.now() - Math.floor(Math.random() * 90) * 86400000).toISOString();
      const row: Record<string, any> = {
        ...template,
        ...RESET,
        id: randomUUID(),
        username,
        email: `${localPart}+seed${nextN++}@${domain}`,
        avatar: pick(AVATARS),
        bio: String(p.bio ?? '').slice(0, 500),
        job_title: String(p.job_title ?? '').slice(0, 100),
        location: String(p.location ?? template.location ?? '').slice(0, 100),
        skills: Array.isArray(p.skills) ? p.skills.slice(0, 5).map(String) : template.skills,
        first_name_encrypted: encryption.encrypt(String(p.first_name ?? 'Alex')),
        last_name_encrypted: encryption.encrypt(String(p.last_name ?? 'Morgan')),
        mentor_bio: template.mentor_bio ? String(p.mentor_bio ?? template.mentor_bio) : null,
        mentee_goals: template.mentee_goals ? String(p.mentee_goal ?? template.mentee_goals) : template.mentee_goals,
        email_notifications: false,
        is_student: isStudent,
        school_encrypted: isStudent ? encryption.encrypt(pick(SCHOOLS)) : null,
        expected_grad_year: isStudent ? new Date().getFullYear() + 1 + Math.floor(Math.random() * 3) : null,
        country_code: 'US',
        last_ip_country: null,
        last_ip_country_at: null,
        created_at: createdAt,
        updated_at: createdAt,
        last_active_at: createdAt,
      };
      if (DRY) {
        if (created < 3) console.log('sample new account:', { username: row.username, email: row.email, job_title: row.job_title, is_student: row.is_student, bio: row.bio });
      } else {
        const cols = Object.keys(row);
        await db.query(
          `INSERT INTO user_profiles (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          cols.map((c) => (row[c] !== null && typeof row[c] === 'object' && !Array.isArray(row[c]) && !(row[c] instanceof Date) ? JSON.stringify(row[c]) : row[c])),
        );
      }
      created++;
    }
    console.log(`  created ${created}/${missing}`);
  }

  // 4. Emails off for every seeded account.
  if (!DRY) {
    const r = await db.query(`UPDATE user_profiles SET email_notifications = false WHERE email LIKE '%+seed%' AND email_notifications`);
    console.log(`email notifications turned off: ${r.rowCount}`);
  }

  // 5. Freeze today's testers.
  const testers = (await db.query(
    `SELECT id FROM user_profiles WHERE email NOT LIKE '%+seed%' AND role = 'user' AND NOT is_deleted`,
  )).rows.map((r) => r.id);
  console.log(`tester accounts agents may engage: ${testers.length}`);
  if (!DRY) {
    await db.query(
      `INSERT INTO system_settings (key, value, updated_at) VALUES ('agents', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = system_settings.value || EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ tester_user_ids: testers })],
    );
  }

  const after = (await db.query(
    `SELECT count(*)::int total, count(*) FILTER (WHERE is_student)::int students,
            count(*) FILTER (WHERE email_notifications)::int email_on
       FROM user_profiles WHERE email LIKE '%+seed%'`,
  )).rows[0];
  console.log(`${DRY ? '[dry run] ' : ''}seeded accounts now:`, after);
  await db.end();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
