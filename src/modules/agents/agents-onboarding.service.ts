import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { getPool } from '../../database/pg-client';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { CompaniesService } from '../companies/companies.service';
import { OTHERS_SPACE, STUDENTS_SPACE } from '../spaces/spaces.constants';
import { AgentsContextService, CastMember, ForumInfo } from './agents-context.service';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor, Persona } from './api-actor';
import { AgentsSettings, skipsSpace } from './agents-settings';
import { AgentJob } from './agents.constants';

type Log = (
  job: AgentJob,
  member: Persona | null,
  action: string,
  entry: { status: 'done' | 'failed' | 'skipped' | 'dry_run'; targetType?: string; targetId?: string | null; createdType?: string; createdId?: string | null; error?: string; preview?: string | null },
) => Promise<unknown>;

const AVATARS = ['🌻', '🌊', '🦋', '🌙', '⭐', '🍀', '🔥', '🌈', '🪴', '🎧', '📚', '☕', '🧩', '🌿', '🕊️', '🎨'];
// Members onboarding per job, and forums each joins per visit.
const JOINERS_PER_JOB = 6;
const pick = <T>(items: T[], rng: () => number): T => items[Math.floor(rng() * items.length)];

// Company spaces (each with its own forums), Others included; Students has its own sign-up path.
export function companySpaces(forums: ForumInfo[], skip: string[] = []): string[] {
  const names = new Map<string, string>();
  for (const f of forums) {
    if (!f.space || f.space.toLowerCase() === STUDENTS_SPACE.toLowerCase()) continue;
    if (skipsSpace({ skip_spaces: skip }, f.space)) continue;
    names.set(f.space.toLowerCase(), f.space);
  }
  return [...names.values()];
}

// Spaces below the floor, emptiest first.
export function spacesShort(spaces: string[], cast: CastMember[], floor: number): { space: string; members: number }[] {
  return spaces
    .map((space) => ({
      space,
      members: cast.filter((m) => m.spaces.some((s) => s.toLowerCase() === space.toLowerCase())).length,
    }))
    .filter((s) => s.members < floor)
    .sort((a, b) => a.members - b.members);
}

// How many of their space's forums a member ends up in: at least 3 (or all, if fewer), the
// rest varies by person but stays the same for them.
export function joinTarget(memberId: string, available: number): number {
  if (available <= 3) return available;
  let h = 0;
  for (const ch of memberId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 3 + (h % (available - 2));
}

const isSchool = (space: string) => /universit|college|school|institute/i.test(space);

// Real US universities and colleges new student accounts attend: public and private, large and
// small, HBCUs and community colleges, across the country. Never invented names.
export const US_UNIVERSITIES = [
  'Arizona State University', 'University of Michigan', 'Georgia State University', 'University of Texas at Austin',
  'Ohio State University', 'Howard University', 'University of California, Berkeley', 'New York University',
  'University of Florida', 'Rutgers University', 'Spelman College', 'Purdue University',
  'University of Washington', 'Morehouse College', 'Texas A&M University', 'Miami Dade College',
  'Columbia University', 'University of Illinois Urbana-Champaign', 'Penn State University', 'Santa Monica College',
  'University of California, Los Angeles', 'University of Southern California', 'Stanford University', 'San Diego State University',
  'University of North Carolina at Chapel Hill', 'North Carolina A&T State University', 'Duke University', 'Georgia Institute of Technology',
  'Emory University', 'Florida State University', 'Florida A&M University', 'University of Central Florida',
  'Boston University', 'Northeastern University', 'Massachusetts Institute of Technology', 'Harvard University',
  'University of Pennsylvania', 'Temple University', 'Johns Hopkins University', 'University of Maryland, College Park',
  'Morgan State University', 'Virginia Tech', 'University of Virginia', 'Hampton University',
  'Northwestern University', 'University of Chicago', 'DePaul University', 'University of Wisconsin-Madison',
  'University of Minnesota', 'Michigan State University', 'Wayne State University', 'Indiana University Bloomington',
  'University of Houston', 'Rice University', 'Prairie View A&M University', 'University of North Texas',
  'University of Colorado Boulder', 'University of Utah', 'Portland State University', 'University of Oregon',
  'Xavier University of Louisiana', 'Tulane University', 'Louisiana State University', 'University of Alabama',
  'Tuskegee University', 'Vanderbilt University', 'Tennessee State University', 'University of Kentucky',
  'Clark Atlanta University', 'CUNY Hunter College', 'Borough of Manhattan Community College', 'Houston Community College',
  'Austin Community College', 'Pasadena City College', 'University of Nevada, Las Vegas', 'University of Arizona',
];

// The university with the fewest test students so far (ties broken at random), so students spread out.
export function leastUsedSchool(counts: Map<string, number>, rng: () => number = Math.random): string {
  const n = (s: string) => counts.get(s.toLowerCase()) ?? 0;
  const fewest = Math.min(...US_UNIVERSITIES.map(n));
  const pool = US_UNIVERSITIES.filter((s) => n(s) === fewest);
  return pool[Math.floor(rng() * pool.length)];
}

// Which space gets the next new member: the one furthest below its target, company spaces first
// on a tie. Students count against their own target.
export function nextSpace(spaces: string[], cast: CastMember[], floor: number, studentTarget: number): string | null {
  const options = spacesShort(spaces, cast, floor).map((s) => ({ space: s.space, ratio: floor ? s.members / floor : 1, rank: 0 }));
  const students = cast.filter((m) => m.isStudent).length;
  if (students < studentTarget) options.push({ space: STUDENTS_SPACE, ratio: students / studentTarget, rank: 1 });
  options.sort((a, b) => a.ratio - b.ratio || a.rank - b.rank);
  return options[0]?.space ?? null;
}

// 6. Onboarding agent: gives every company space enough test members, and has members join their
// space's forums over time, as people do after signing up, so they can post and take part there.
@Injectable()
export class AgentsOnboardingService {
  private readonly logger = new Logger(AgentsOnboardingService.name);
  rng: () => number = Math.random;

  constructor(
    private readonly context: AgentsContextService,
    private readonly llm: AgentsLlmClient,
    private readonly api: ApiActor,
    private readonly companies: CompaniesService,
    private readonly encryption: EncryptionUtil,
  ) {}

  protected pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async run(job: AgentJob, settings: AgentsSettings, log: Log): Promise<void> {
    const forums = await this.context.forums();
    const usable = forums.filter((f) => !skipsSpace(settings, f.space));
    const space = nextSpace(companySpaces(usable), await this.context.loadCast(), settings.min_space_members, settings.min_students);
    if (space) await this.addMember(job, settings, space, usable, log);
    await this.joinRound(job, usable, log);
  }

  // A new member for a space: an identity written by the model, the space's company set the same
  // way sign-up sets it, then a first look around their space's forums.
  private async addMember(job: AgentJob, settings: AgentsSettings, space: string, forums: ForumInfo[], log: Log) {
    const others = space.toLowerCase() === OTHERS_SPACE.toLowerCase();
    const student = space.toLowerCase() === STUDENTS_SPACE.toLowerCase();
    // A university's own space (e.g. Memorial University) is its staff's workplace; students sign
    // up through the Students space instead.
    const campusStaff = !student && isSchool(space);
    const schoolName = student ? leastUsedSchool(await this.schoolCounts(), this.rng) : null;
    const who = student
      ? `is a student at ${schoolName} (pick a realistic major and year; some also work part-time)`
      : others
        ? 'works at a small or local US business (invent its name; not a well-known brand)'
        : campusStaff
          ? `works at ${space} as staff, faculty or a researcher (not a student)`
          : `works at ${space}`;
    const out = await this.llm.json<any>(
      'You invent realistic, diverse but fictional members of an anonymous US peer-support community. Reply with JSON only.',
      `Create one fictional person who ${who}. Vary age, background and life stage.
JSON: {"first_name": "...", "last_name": "...", "handle": "lowercase letters only, 4-10 chars", "bio": "1-2 sentences in first person", "job_title": "${
        student ? 'e.g. Nursing student, or Junior studying economics' : '...'
      }"${others ? ', "company": "the invented business name"' : ''}, "location": "US city, state", "skills": ["3 short skills"]}`,
      { prefer: settings.llm, maxTokens: 600, temperature: 1 },
    );
    const companyName = others ? String(out?.company ?? '').trim() : space;
    if (!out?.first_name || !out?.handle || (others && !companyName)) throw new Error('The model returned an incomplete member');

    // Students sign up with a school and no company; everyone else's company is set as sign-up sets it.
    let companyColumns: Record<string, unknown> = { company_encrypted: null, company_type: null, company_key: null };
    let label = `Students (${schoolName})`;
    if (!student) {
      const resolved = await this.companies.resolve(companyName);
      // A listed company must land in its own space, and an invented one in Others.
      const landsIn = resolved.columns.company_type === 'other' ? OTHERS_SPACE : resolved.name;
      if (landsIn.toLowerCase() !== space.toLowerCase()) {
        return log(job, null, 'create_account', { status: 'skipped', error: `"${companyName}" would not land in ${space}` });
      }
      companyColumns = resolved.columns;
      label = others ? `Others (${resolved.name})` : space;
    }
    const preview = `${out.handle} (${String(out.job_title ?? '').slice(0, 60)}) joins ${label}`;
    if (job.dryRun) return log(job, null, 'create_account', { status: 'dry_run', preview });

    const client = await getPool().connect();
    let persona: Persona;
    try {
      await client.query('BEGIN');
      // One account at a time, so seed numbers and usernames never collide between jobs.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('agents:onboarding'))`);
      const template = (
        await client.query(
          `SELECT * FROM user_profiles WHERE email LIKE '%+seed%' AND NOT is_deleted AND NOT is_deactivated
             AND has_completed_onboarding ORDER BY random() LIMIT 1`,
        )
      ).rows[0];
      if (!template) throw new Error('No seeded account to copy settings from');
      const top = (
        await client.query(
          `SELECT coalesce(max((substring(email from '[+]seed([0-9]+)@'))::int), 0) AS n FROM user_profiles WHERE email LIKE '%+seed%'`,
        )
      ).rows[0].n as number;
      const [local, domain] = [String(template.email).split('+')[0], String(template.email).split('@')[1]];
      const base = String(out.handle).toLowerCase().replace(/[^a-z]/g, '').slice(0, 10) || 'member';
      let username = '';
      for (let i = 0; i < 20 && !username; i++) {
        const tryName = `${base}${10 + Math.floor(this.rng() * (i < 10 ? 990 : 9990))}`;
        const taken = await client.query(`SELECT 1 FROM user_profiles WHERE lower(username) = $1`, [tryName]);
        if (!taken.rowCount) username = tryName;
      }
      if (!username) throw new Error('Could not find a free username');
      const now = new Date().toISOString();
      const row: Record<string, any> = {
        ...template,
        reputation_score: 0, total_posts: 0, total_comments: 0, helpful_votes_received: 0,
        mentorship_sessions_completed: 0, successful_referrals: 0, badges: [],
        id: randomUUID(),
        username,
        email: `${local}+seed${top + 1}@${domain}`,
        avatar: pick(AVATARS, this.rng),
        bio: String(out.bio ?? '').slice(0, 500),
        job_title: String(out.job_title ?? '').slice(0, 100),
        location: String(out.location ?? template.location ?? '').slice(0, 100),
        skills: Array.isArray(out.skills) ? out.skills.slice(0, 5).map(String) : template.skills,
        first_name_encrypted: this.encryption.encrypt(String(out.first_name)),
        last_name_encrypted: this.encryption.encrypt(String(out.last_name ?? '')),
        ...companyColumns,
        company_alumni_encrypted: null,
        is_company_verified: false,
        company_verified_at: null,
        company_verification_email: null,
        verification_email_hash: null,
        google_id: null,
        apple_id: null,
        password_hash: null,
        is_student: student,
        school_encrypted: student ? this.encryption.encrypt(schoolName!) : null,
        show_school: student ? this.rng() < 0.5 : false,
        expected_grad_year: student ? new Date().getFullYear() + 1 + Math.floor(this.rng() * 3) : null,
        email_notifications: false,
        country_code: 'US',
        last_ip_country: null,
        last_ip_country_at: null,
        created_at: now,
        updated_at: now,
        last_active_at: now,
      };
      const cols = Object.keys(row);
      await client.query(
        `INSERT INTO user_profiles (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        cols.map((c) => (row[c] !== null && typeof row[c] === 'object' && !Array.isArray(row[c]) && !(row[c] instanceof Date) ? JSON.stringify(row[c]) : row[c])),
      );
      await client.query('COMMIT');
      persona = { id: row.id, email: row.email, username, country: 'US' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    this.context.forgetCast();
    await log(job, persona, 'create_account', { status: 'done', createdType: 'user', createdId: persona.id, preview });
    // A first look around: a couple of their space's forums straight away, the rest on later visits.
    const mine = forums.filter((f) => f.space && f.space.toLowerCase() === space.toLowerCase());
    for (const forum of [...mine].sort(() => this.rng() - 0.5).slice(0, 2)) {
      await this.pause(5000 + Math.floor(this.rng() * 25000));
      await this.join(job, persona, forum, log);
    }
  }

  // How many test students each university already has.
  private async schoolCounts(): Promise<Map<string, number>> {
    const { rows } = await getPool().query(
      `SELECT school_encrypted FROM user_profiles
        WHERE email LIKE '%+seed%' AND is_student AND NOT is_deleted AND school_encrypted IS NOT NULL`,
    );
    const counts = new Map<string, number>();
    for (const r of rows) {
      try {
        const name = this.encryption.decrypt(r.school_encrypted).toLowerCase();
        counts.set(name, (counts.get(name) ?? 0) + 1);
      } catch {
        /* unreadable: ignore */
      }
    }
    return counts;
  }

  // Members who haven't yet joined as many of their space's forums as they will, fewest first, each
  // join one or two more.
  private async joinRound(job: AgentJob, forums: ForumInfo[], log: Log) {
    const cast = await this.context.loadCast();
    const spaceForums = (m: CastMember) => forums.filter((f) => f.space && this.context.canSee(m, f.space));
    const joined = await this.context.memberships(cast.map((m) => m.id));
    const behind = cast
      .map((m) => {
        const all = spaceForums(m);
        const have = joined.get(m.id) ?? new Set<string>();
        const open = all.filter((f) => !have.has(f.id));
        const need = joinTarget(m.id, all.length) - (all.length - open.length);
        return { m, open, need, have: have.size, tie: this.rng() };
      })
      .filter((x) => x.need > 0 && x.open.length)
      .sort((a, b) => a.have - b.have || a.tie - b.tie)
      .slice(0, JOINERS_PER_JOB);
    for (const { m, open, need } of behind) {
      const count = Math.min(need, open.length, 1 + Math.floor(this.rng() * 2));
      for (const forum of [...open].sort(() => this.rng() - 0.5).slice(0, count)) {
        await this.pause(5000 + Math.floor(this.rng() * 35000));
        await this.join(job, m, forum, log);
      }
    }
  }

  private async join(job: AgentJob, member: Persona, forum: ForumInfo, log: Log) {
    const where = `${forum.name} (${forum.space})`;
    if (job.dryRun) return log(job, member, 'join_forum', { status: 'dry_run', targetType: 'forum', targetId: forum.id, preview: where });
    try {
      await this.api.call(member, 'POST', `/forum/${forum.id}/join`);
      await log(job, member, 'join_forum', { status: 'done', targetType: 'forum', targetId: forum.id, preview: where });
    } catch (error: any) {
      await log(job, member, 'join_forum', { status: 'failed', targetType: 'forum', targetId: forum.id, error: String(error?.message ?? error) });
    }
  }
}
