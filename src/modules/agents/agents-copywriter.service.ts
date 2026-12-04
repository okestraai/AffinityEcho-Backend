import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getPool } from '../../database/pg-client';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { AgentsLlmClient } from './agents-llm.client';
import {
  COPY_ANGLES,
  CopyAngle,
  CopyBrief,
  CopyBriefItem,
  copywriterPrompt,
  humanize,
} from './agents-prompts';

export interface CopyRequest {
  userId: string;
  // The member's first name; put in front of the subject afterwards, so the model never sees it.
  name: string;
  period: 'daily' | 'weekly';
  items: CopyBriefItem[];
  newReplies: number;
  recentSubjects: string[];
  // The template subject, used whenever the agent can't do better.
  fallback: string;
  // Per member per day, so angles rotate.
  seed: string;
}

export interface DigestCopy {
  subject: string;
  preheader?: string;
  // Index into the request's items of the item the subject is about.
  lead?: number;
  angle: CopyAngle | 'template';
  source: 'agent' | 'template';
}

interface Candidate {
  angle: string;
  lead: number;
  subject: string;
  preheader: string;
}

export const SUBJECT_MAX = 78;
const HYPE = /\b(urgent|exclusive|act now|don'?t miss|won'?t believe|you need to see)\b/i;
// Allowed only when the item itself is about them (a topic about AI at work is fine to name).
const TELLS = ['ai', 'bot', 'bots', 'algorithm', 'free'];
const EMOJI = /\p{Extended_Pictographic}/u;
// Lines that reveal what we know about the reader, or pin someone else's story on them.
const LEAKS = /\b(as (a|an|someone)\b|based on|your (profile|role|work|job|field|background)|you'?re back|welcome back|we saved|we noticed|we know)/i;
const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'is', 'you', 'your', 'this', 'that', 'it', 'with', 'what', 'about']);

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/\{name\}/g, ' ')
      .split(/[^\p{L}\p{N}']+/u)
      .filter((w) => w && !STOP.has(w)),
  );

/** Share of words two lines have in common (Jaccard). */
export function overlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

const norm = (s: string) => s.toLowerCase().replace(/[…"“”‘’']/g, '').replace(/\s+/g, ' ').trim();

// Copywriter agent: writes each real member's digest subject, inbox preview and opening line from
// their profile and habits. It works for real members (never through a test account), uses only the
// self-hosted vLLM so profile data stays on our servers, and falls back to the template subject.
@Injectable()
export class AgentsCopywriterService {
  private readonly logger = new Logger(AgentsCopywriterService.name);
  // Subjects already chosen today, so members don't all get the same line.
  private today = { day: '', subjects: [] as string[] };

  constructor(
    private readonly config: ConfigService,
    private readonly llm: AgentsLlmClient,
    private readonly encryption: EncryptionUtil,
  ) {}

  get enabled(): boolean {
    return (this.config.get<string>('DIGEST_COPYWRITER') ?? 'on').toLowerCase() !== 'off';
  }

  async write(req: CopyRequest): Promise<DigestCopy> {
    const template: DigestCopy = { subject: req.fallback, angle: 'template', source: 'template' };
    if (!this.enabled || !req.items.length) return template;
    const day = req.seed.split(':').pop() ?? '';
    if (this.today.day !== day) this.today = { day, subjects: [] };
    let brief: CopyBrief;
    try {
      brief = await this.brief(req);
    } catch (err) {
      this.logger.warn(`Copywriter couldn't read the member; using the template subject: ${String(err)}`);
      return template;
    }
    // Two drafts at most: the small model sometimes returns broken JSON or nothing usable.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { system, user } = copywriterPrompt(brief);
        const out = await this.llm.json<{ candidates?: Candidate[] }>(system, user, {
          prefer: 'vllm',
          vllmOnly: true,
          maxTokens: 700,
          temperature: 0.9,
        });
        const best = this.choose(out?.candidates ?? [], req, brief);
        if (best) {
          this.today.subjects.push(best.subject);
          return best;
        }
      } catch (err) {
        this.logger.warn(`Copywriter draft ${attempt} failed: ${String(err)}`);
      }
    }
    this.logger.warn('Copywriter: no draft passed review; using the template subject');
    return template;
  }

  /** Reviews the drafts and returns the best one, with the member's name filled in. */
  choose(candidates: Candidate[], req: CopyRequest, brief: Pick<CopyBrief, 'forums'>): DigestCopy | null {
    const memberForums = new Set(brief.forums.map((f) => f.toLowerCase()));
    const scored = candidates
      .map((c) => this.review(c, req))
      .filter((c): c is DigestCopy & { lead: number } => !!c)
      .map((c) => {
        const seen = [...req.recentSubjects, ...this.today.subjects];
        const novelty = 1 - Math.max(0, ...seen.map((s) => overlap(c.subject, s)));
        const len = c.subject.length;
        const fit = len >= 35 && len <= 60 ? 1 : len >= 28 ? 0.6 : 0.2;
        const forum = req.items[c.lead]?.forum;
        const hook = forum && memberForums.has(forum.toLowerCase()) ? 1 : 0;
        return { c, score: novelty * 3 + fit + hook };
      })
      .sort((a, b) => b.score - a.score);
    return scored[0]?.c ?? null;
  }

  /** One draft through the editor's checks; null means it's dropped. */
  review(c: Candidate, req: CopyRequest): (DigestCopy & { lead: number }) | null {
    if (!c || typeof c.subject !== 'string') return null;
    const lead = Number(c.lead);
    if (!Number.isInteger(lead) || lead < 0 || lead >= req.items.length) return null;
    // The model writes what follows "<name>, ". Small models still sometimes open with a name of their
    // own ("Drew, ...") or the placeholder, so a leading name or placeholder is dropped.
    let body = c.subject
      .trim()
      // Wrapping quotes around the whole line (but not a quote that starts it).
      .replace(/^"([^"]*)"$/, '$1')
      .replace(/\s*—\s*/g, ', ')
      .replace(/^\{name\}\s*[,:]?\s*/i, '')
      .replace(/^\p{Lu}\p{Ll}+,\s+/u, '')
      .replace(/\s+/g, ' ')
      .trim();
    // A fragment like "blank pages" says too little to open.
    if (body.length < 12 || body.split(' ').length < 3) return null;
    // Lowercase the first word after the comma, unless it's "I" or an acronym.
    if (/^\p{Lu}\p{Ll}/u.test(body) && !/^I\b/.test(body)) body = body.charAt(0).toLowerCase() + body.slice(1);
    const subject = `${req.name}, ${body}`;
    let preheader = humanize(String(c.preheader ?? '').replace(/\{name\}/g, '').replace(/^[\s.…]+/, ''));
    if (preheader) preheader = preheader.charAt(0).toUpperCase() + preheader.slice(1);
    if (subject.length > SUBJECT_MAX || preheader.length > 140) return null;

    // Concrete: the subject shares a real word with the item it's about.
    const leadWords = words(req.items[lead].text);
    if (![...words(body)].some((w) => w.length >= 3 && leadWords.has(w))) return null;

    const itemWords = words(req.items.map((it) => it.text).join(' '));
    for (const text of [subject, preheader]) {
      if (HYPE.test(text) || LEAKS.test(text) || EMOJI.test(text) || /!!/.test(text) || /\{|\}/.test(text)) return null;
      const said = words(text);
      if (TELLS.some((w) => said.has(w) && !itemWords.has(w))) return null;
      // A run of capitals reads as shouting (short acronyms like "HR" are fine).
      if (/\b[A-Z]{5,}\b/.test(text)) return null;
    }

    // Numbers must come from the items, never be invented.
    const facts = req.items
      .map((it) => `${it.text} ${it.replies} ${it.closesIn ?? ''} ${it.forum ?? ''}`)
      .join(' ') + ` ${req.newReplies}`;
    const known = new Set(facts.match(/\d+/g) ?? []);
    for (const n of `${subject} ${preheader}`.match(/\d+/g) ?? []) if (!known.has(n)) return null;

    // Quoted words must really be from the item.
    const source = norm(req.items[lead].text);
    for (const q of subject.match(/["“]([^"”]+)["”]/g) ?? []) {
      const inner = norm(q);
      if (inner && !source.includes(inner)) return null;
    }

    if (req.recentSubjects.some((s) => norm(s) === norm(subject))) return null;
    const angle = (c.angle in COPY_ANGLES ? c.angle : 'headline') as CopyAngle;
    return { subject, preheader: preheader || undefined, lead, angle, source: 'agent' };
  }

  /** Today's angles: a rotating four, with the ones that fit this member's situation first. */
  angles(stage: CopyBrief['stage'], newReplies: number, seed: string): CopyAngle[] {
    const pool: CopyAngle[] = ['question', 'checkin', 'headline', 'take', 'playful'];
    let h = 0;
    for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const rotated = pool.map((_, i) => pool[(h + i) % pool.length]);
    const first: CopyAngle[] = [];
    if (newReplies > 0) first.push('replies');
    if (stage === 'lapsed' || stage === 'dormant') first.push('comeback');
    return [...first, ...rotated].slice(0, 4);
  }

  /** What the agent knows about the member: work, interests and habits. Never name, identity or company. */
  async brief(req: CopyRequest): Promise<CopyBrief> {
    const { rows } = await getPool().query(
      `SELECT p.job_title, p.career_level_encrypted, p.skills, p.mentee_interests, p.mentee_goals,
              p.is_student, p.last_active_at, p.created_at, p.total_posts, p.total_comments,
              (SELECT coalesce(array_agg(f.name), '{}') FROM forum_members m JOIN forums f ON f.id = m.forum_id
                 WHERE m.user_id = p.id) AS joined,
              (SELECT coalesce(array_agg(DISTINCT f.name), '{}') FROM (
                 SELECT t.forum_id FROM forum_comments c JOIN forum_topics t ON t.id = c.topic_id WHERE c.user_id = p.id
                 UNION SELECT t.forum_id FROM topic_reactions r JOIN forum_topics t ON t.id = r.topic_id WHERE r.user_id = p.id
                 UNION SELECT forum_id FROM forum_topics WHERE user_id = p.id
               ) x JOIN forums f ON f.id = x.forum_id) AS engaged,
              (SELECT count(*)::int FROM forum_comments WHERE user_id = p.id) AS topic_replies,
              (SELECT count(*)::int FROM feed_comments WHERE user_id = p.id) AS feed_replies,
              (SELECT count(*)::int FROM nook_messages WHERE user_id = p.id) AS nook_messages,
              (SELECT count(*)::int FROM topic_reactions WHERE user_id = p.id)
                + (SELECT count(*)::int FROM feed_reactions WHERE user_id = p.id) AS reactions,
              (SELECT count(*)::int FROM feed_views WHERE user_id = p.id) AS views
         FROM user_profiles p WHERE p.id = $1`,
      [req.userId],
    );
    const p: any = rows[0] ?? {};

    let careerLevel = '';
    if (p.career_level_encrypted) {
      try {
        careerLevel = this.encryption.decrypt(p.career_level_encrypted);
      } catch {
        careerLevel = '';
      }
    }

    const now = Date.now();
    const daysAway = p.last_active_at ? Math.floor((now - new Date(p.last_active_at).getTime()) / 86400000) : null;
    const ageDays = p.created_at ? (now - new Date(p.created_at).getTime()) / 86400000 : Infinity;
    const stage: CopyBrief['stage'] =
      ageDays <= 7 ? 'new' : daysAway == null || daysAway > 60 ? 'dormant' : daysAway > 14 ? 'lapsed' : 'active';

    const posted = Number(p.total_posts ?? 0);
    const replied = Number(p.topic_replies ?? 0) + Number(p.feed_replies ?? 0) + Number(p.nook_messages ?? 0);
    const reacted = Number(p.reactions ?? 0);
    const habits = [
      posted ? `has started ${posted} conversation${posted === 1 ? '' : 's'}` : 'has never started a conversation',
      replied ? `has replied ${replied} time${replied === 1 ? '' : 's'}` : 'has never replied',
      reacted ? `has reacted ${reacted} time${reacted === 1 ? '' : 's'}` : '',
      Number(p.nook_messages ?? 0) ? 'has talked in Nooks' : '',
      !posted && !replied && Number(p.views ?? 0) ? 'mostly reads without posting' : '',
    ]
      .filter(Boolean)
      .join(', ');

    const forums = [...new Set<string>([...(p.engaged ?? []), ...(p.joined ?? [])])].slice(0, 8);
    return {
      period: req.period,
      stage,
      daysAway,
      work: [p.job_title, careerLevel, p.is_student ? 'student' : '', ...(p.skills ?? []).slice(0, 4)]
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v: string) => v.trim().slice(0, 60)),
      interests: [...(p.mentee_interests ?? []).slice(0, 4), p.mentee_goals]
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v: string) => v.trim().slice(0, 100)),
      forums,
      habits,
      newReplies: req.newReplies,
      items: req.items,
      recentSubjects: req.recentSubjects,
      angles: this.angles(stage, req.newReplies, req.seed),
    };
  }
}
