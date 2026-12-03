import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { getPool } from '../../database/pg-client';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { CompaniesService } from '../companies/companies.service';
import { OTHERS_SPACE, STUDENTS_SPACE } from '../spaces/spaces.constants';
import { AgentsContextService, CastMember, ForumInfo } from './agents-context.service';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor, Persona } from './api-actor';
import { AgentsSettings } from './agents-settings';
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
export function companySpaces(forums: ForumInfo[]): string[] {
  const names = new Map<string, string>();
  for (const f of forums) {
    if (!f.space || f.space.toLowerCase() === STUDENTS_SPACE.toLowerCase()) continue;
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
    const short = spacesShort(companySpaces(forums), await this.context.loadCast(), settings.min_space_members);
    if (short.length) await this.addMember(job, settings, short[0].space, forums, log);
    await this.joinRound(job, forums, log);
  }

  // A new member for a space: an identity written by the model, the space's company set the same
  // way sign-up sets it, then a first look around their space's forums.
  private async addMember(job: AgentJob, settings: AgentsSettings, space: string, forums: ForumInfo[], log: Log) {
    const others = space.toLowerCase() === OTHERS_SPACE.toLowerCase();
    const school = isSchool(space);
    const out = await this.llm.json<any>(
      'You invent realistic, diverse but fictional members of an anonymous US peer-support community. Reply with JSON only.',
      `Create one fictional person who ${
        others
          ? 'works at a small or local US business (invent its name; not a well-known brand)'
          : school
            ? `studies or works at ${space}`
            : `works at ${space}`
      }. Vary age, background and life stage.
JSON: {"first_name": "...", "last_name": "...", "handle": "lowercase letters only, 4-10 chars", "bio": "1-2 sentences in first person", "job_title": "..."${
        school ? ', "is_student": true or false' : ''
      }${others ? ', "company": "the invented business name"' : ''}, "location": "US city, state", "skills": ["3 short skills"]}`,
      { prefer: settings.llm, maxTokens: 600, temperature: 1 },
    );
    const companyName = others ? String(out?.company ?? '').trim() : space;
    if (!out?.first_name || !out?.handle || (others && !companyName)) throw new Error('The model returned an incomplete member');

    const resolved = await this.companies.resolve(companyName);
    // A listed company must land in its own space, and an invented one in Others.
    const landsIn = resolved.columns.company_type === 'other' ? OTHERS_SPACE : resolved.name;
    if (landsIn.toLowerCase() !== space.toLowerCase()) {
      return log(job, null, 'create_account', { status: 'skipped', error: `"${companyName}" would not land in ${space}` });
    }
    const student = school && out?.is_student === true;
    const preview = `${out.handle} (${String(out.job_title ?? '').slice(0, 60)}) joins ${space}${others ? ` from ${resolved.name}` : ''}${student ? ', student' : ''}`;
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
        ...resolved.columns,
        company_alumni_encrypted: null,
        is_company_verified: false,
        company_verified_at: null,
        company_verification_email: null,
        verification_email_hash: null,
        google_id: null,
        apple_id: null,
        password_hash: null,
        is_student: student,
        school_encrypted: student ? this.encryption.encrypt(space) : null,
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
    const mine = forums.filter((f) => f.space && (f.space.toLowerCase() === space.toLowerCase() || (student && f.space.toLowerCase() === STUDENTS_SPACE.toLowerCase())));
    for (const forum of [...mine].sort(() => this.rng() - 0.5).slice(0, 2)) {
      await this.pause(5000 + Math.floor(this.rng() * 25000));
      await this.join(job, persona, forum, log);
    }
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
