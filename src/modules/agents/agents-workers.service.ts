import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { supabaseAdmin } from '../../database/supabase.client';
import { AgentsContextService, CastMember, Thread, ThreadComment, ThreadType } from './agents-context.service';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor, ApiActionError, Persona } from './api-actor';
import { AgentsOnboardingService } from './agents-onboarding.service';
import { AgentsSettings, skipsSpace } from './agents-settings';
import {
  AGENTS_QUEUE,
  AgentJob,
  ENGAGE_BATCH,
  EngageAct,
  FOLLOW_UP_CAP_MS,
  MANUAL_WINDOW_MS,
  MIN_REPLY_GAP_MS,
  MIN_THREAD_AGE_MS,
} from './agents.constants';
import { AgentsConductorService } from './agents-conductor.service';
import { AgentsNewsService } from './agents-news.service';
import { AgentsCriticService, CriticScores, CriticVerdict, criticNotes, personaSummary } from './agents-critic.service';
import type { CriticContext, CriticKind } from './agents-prompts';

interface CriticOutcome {
  verdict: CriticVerdict;
  scores: CriticScores | null;
  notes: string;
}

// Held back by the editor: rejected after a rewrite, or no editor could be reached.
const heldBack = (c: CriticOutcome | null) => !!c && (c.verdict === 'rejected' || c.verdict === 'unavailable');
const criticFields = (c: CriticOutcome | null) =>
  c ? { criticVerdict: c.verdict, criticScores: c.scores, criticNotes: c.notes } : {};
import {
  REACTIONS,
  ReplyPlan,
  commentPrompt,
  engagePrompt,
  feedPrompt,
  forumPrompt,
  humanize,
  nookPrompt,
  pickStyle,
  pickSubject,
  spaceLine,
} from './agents-prompts';

// How many replies a thread may get from agents before they leave it to grow on its own.
const THREAD_CAP: Record<ThreadType, number> = { topic: 14, nook: 24, post: 10 };
// Most comments one account leaves in a single thread (the author answering people, a member coming back).
const MAX_PER_THREAD = { author: 5, member: 3 };

const MINUTE = 60 * 1000;
const JOB_OPTS = { removeOnComplete: 500, removeOnFail: 500 };

const pick = <T>(items: T[], rng: () => number = Math.random): T => items[Math.floor(rng() * items.length)];
// What the News agent weighs a theme's fit against: the person's work, studies and interests.
const personaContext = (m: CastMember) =>
  [m.jobTitle, m.isStudent ? 'student university college campus' : '', ...((m as any).interests ?? [])].filter(Boolean).join(' ');
const chance = (p: number) => Math.random() < p;
const clip = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);
const tagsOf = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : [])
    .map((t) => String(t).toLowerCase().replace(/[^a-z0-9-]/g, ''))
    .filter(Boolean)
    .slice(0, max);

// A random order that strongly favours the least-used: weight 1/(1+uses)^2, sampled without
// replacement (Efraimidis-Spirakis). Busy accounts and busy forums still appear, just rarely first.
export function fairOrder<T>(items: T[], usesOf: (item: T) => number, rng: () => number = Math.random): T[] {
  return items
    .map((item) => {
      const w = 1 / (1 + Math.max(0, usesOf(item))) ** 2;
      return { item, key: Math.log(Math.max(rng(), 1e-12)) / w };
    })
    .sort((a, b) => b.key - a.key)
    .map((x) => x.item);
}

// Forums to try for a new topic, quietest first: fewest topics this week, and a forum that got a
// topic in the last 12 hours counts as busier still.
export function rankForums<F extends { id: string }>(
  forums: F[],
  activity: Map<string, { recent: number; lastAt: number }>,
  rng: () => number = Math.random,
  now = Date.now(),
): F[] {
  return fairOrder(
    forums,
    (f) => {
      const a = activity.get(f.id);
      if (!a) return 0;
      return a.recent + (now - a.lastAt < 12 * 60 * MINUTE ? 2 : 0);
    },
    rng,
  );
}

const STOP = new Set(
  'the and that this with have from your just about what when they them their there been were would could should into over after again still some more than then also only very really because which while where being does anyone else feel like even know today dont didnt cant wont ive im its it’s you’re i’m'.split(' '),
);
const stems = (text: string) =>
  new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
      .map((w) => w.slice(0, 4)),
  );
const overlap = (a: Set<string>, b: Set<string>) => {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n < 6 ? 0 : n / Math.min(a.size, b.size);
};
// People in the writer's life the model reaches for again and again ("my brother got laid off").
const ANCHORS = [
  'brother', 'sister', 'mom', 'mother', 'dad', 'father', 'son', 'daughter', 'wife', 'husband', 'partner',
  'boyfriend', 'girlfriend', 'roommate', 'neighbor', 'neighbour', 'cousin', 'aunt', 'uncle', 'grandma',
  'grandmother', 'grandpa', 'grandfather', 'boss', 'manager', 'coworker', 'coworkers', 'colleague', 'mentor',
  'professor', 'teacher', 'kid', 'kids', 'best friend', 'in-law', 'in law',
];
const anchorsIn = (text: string) =>
  new Set(ANCHORS.filter((a) => new RegExp(`\\bmy ${a.replace('-', '[- ]?')}s?\\b`, 'i').test(text)));

// An earlier take on the same news story that a draft is too close to: the same person in their life
// ("my brother") or much of the same distinctive wording. Stricter than nearDuplicate on purpose.
export function similarTake(draft: { title?: string; body: string }, taken: string[]): string | null {
  const text = `${draft.title ?? ''} ${draft.body}`;
  const mine = stems(text);
  const people = anchorsIn(text);
  for (const t of taken) {
    if ([...anchorsIn(t)].some((a) => people.has(a))) return t;
    const theirs = stems(t);
    if (!mine.size || !theirs.size) continue;
    let n = 0;
    for (const w of mine) if (theirs.has(w)) n++;
    if (n >= 4 && n / Math.min(mine.size, theirs.size) >= 0.3) return t;
  }
  return null;
}

// Phrasing that gives a post away as written about the news rather than lived: openers like "In light of",
// talk of headlines and reports, sign-offs like "Thoughts?". Returns the phrase found, or null.
const NEWSY: RegExp[] = [
  /\bin light of\b/i,
  /^\s*(with|given) (the )?(recent|latest|ongoing|current)\b/i,
  /\bamid(st)?\b/i,
  /\bas we navigate\b/i,
  /\bin today'?s (world|climate|economy|landscape|environment)\b/i,
  /\b(the|in the|on the) news\b/i,
  /\bnews (about|that|of)\b/i,
  /\bheadlines?\b/i,
  /\b(reports?|studies|experts?) (say|says|show|shows|suggest|suggests)\b/i,
  /\baccording to\b/i,
  /\brecent (reports?|developments?|events?|announcements?|news)\b/i,
  /\blet'?s (discuss|talk about|unpack)\b/i,
  /\bit'?s (important|crucial|essential) to\b/i,
  /\b(sparked|ignit(ed|es)) (a )?(debate|conversation|discussion)s?\b/i,
  /\bthoughts\?\s*$/i,
  /\bwhat are your thoughts\b/i,
];
export function newsyTell(text: string): string | null {
  for (const re of NEWSY) {
    const m = re.exec(String(text ?? ''));
    if (m) return m[0].trim();
  }
  return null;
}

// Two short titles about the same thing: most words shared, measured against the longer one so a
// title never "matches" a whole post body that happens to contain its words.
const sameTitle = (a: Set<string>, b: Set<string>) => {
  if (b.size > 14) return false;
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n >= 3 && n / Math.max(a.size, b.size) >= 0.5;
};

// The recent item a draft retells, if any: a near-identical opening line (title) or a body that
// shares most of its distinctive words with something already posted.
export function nearDuplicate(draft: { title?: string; body: string }, recent: string[]): string | null {
  const title = stems(draft.title ?? '');
  const body = stems(`${draft.title ?? ''} ${draft.body}`);
  for (const r of recent) {
    const [head] = r.split(':');
    const rTitle = stems(head);
    if (title.size >= 3 && rTitle.size >= 3 && sameTitle(title, rTitle)) return r;
    const rBody = stems(r);
    if (body.size >= 8 && rBody.size >= 8 && overlap(body, rBody) >= 0.5) return r;
  }
  return null;
}

// The id of what an API call created, whatever shape the endpoint answers with.
export function idOf(result: any): string | null {
  if (!result || typeof result !== 'object') return null;
  if (typeof result.id === 'string') return result.id;
  for (const key of ['topic', 'nook', 'post', 'comment', 'message', 'data']) {
    if (typeof result[key]?.id === 'string') return result[key].id;
  }
  return null;
}

// When the replies to a new thread arrive, in ms from now: the first 8 to 90 minutes in (mostly
// early), the rest 5 minutes to 3 hours apart, squeezed to fit inside maxMs.
export function followUpDelays(count: number, maxMs: number, rng: () => number = Math.random): number[] {
  if (count <= 0) return [];
  const cap = Math.max(MINUTE, maxMs);
  const out: number[] = [];
  let t = (8 + 82 * rng() ** 2) * MINUTE;
  for (let i = 0; i < count; i++) {
    out.push(t);
    t += (5 + 175 * rng() ** 2) * MINUTE;
  }
  const last = out[out.length - 1];
  const scale = last > cap ? (cap * 0.95) / last : 1;
  const floor = Math.min(4 * MINUTE, cap / 2);
  return out.map((d) => Math.min(cap, Math.max(floor, Math.floor(d * scale))));
}

// Someone commented (or the thread went up) moments ago, so a reply now would look staged.
export function isBusy(thread: Thread, now = Date.now()): boolean {
  const times = [thread.createdAt, ...thread.comments.map((c) => c.createdAt)].filter(
    (t): t is number => typeof t === 'number' && Number.isFinite(t),
  );
  if (!times.length) return false;
  return now - Math.max(...times) < MIN_REPLY_GAP_MS;
}

// The rule every reply obeys: never under your own comment, and never a top-level comment on
// your own thread or a second top-level comment in a thread you already joined.
export function replyAllowed(thread: Thread, memberId: string, parent: ThreadComment | null): boolean {
  if (parent) return parent.userId !== memberId;
  return memberId !== thread.authorId && !thread.comments.some((c) => c.userId === memberId);
}

// Who replies next, and to what. `people` are the members who may act in this thread's space today.
export function chooseReply(thread: Thread, people: string[], rng: () => number = Math.random): ReplyPlan | null {
  const author = thread.authorId;
  const comments = thread.comments;
  const spoken = new Set(comments.map((c) => c.userId));
  const countBy = (id: string) => comments.filter((c) => c.userId === id).length;
  const answeredBy = (c: ThreadComment, id: string) => comments.some((r) => r.parentId === c.id && r.userId === id);

  // The author answers someone else's comment they haven't answered yet, most likely a recent one.
  const unanswered = comments.filter((c) => c.userId !== author && !answeredBy(c, author));
  const authorCan = people.includes(author) && unanswered.length > 0 && countBy(author) < MAX_PER_THREAD.author;
  const authorPlan = (): ReplyPlan => ({
    mode: 'author',
    memberId: author,
    parent: pick(unanswered.slice(-3), rng),
    allowed: [],
  });
  if (authorCan && rng() < 0.3) return authorPlan();

  const fresh = people.filter((id) => id !== author && !spoken.has(id));
  if (fresh.length) {
    // `people` arrive least-used first, so the first fresh voice keeps work spread across the cast.
    return { mode: 'new', memberId: fresh[0], parent: null, allowed: comments.map((_, i) => i) };
  }

  // Someone who already commented comes back, only ever to answer another person.
  const returners = people
    .filter((id) => id !== author && spoken.has(id) && countBy(id) < MAX_PER_THREAD.member)
    .sort(() => rng() - 0.5);
  for (const id of returners) {
    const mine = new Set(comments.filter((c) => c.userId === id).map((c) => c.id));
    const open = comments.filter((c) => c.userId !== id && !answeredBy(c, id));
    const toMe = open.filter((c) => c.parentId && mine.has(c.parentId));
    const pool = toMe.length ? toMe : open;
    if (pool.length) return { mode: 'return', memberId: id, parent: pick(pool, rng), allowed: [] };
  }
  return authorCan ? authorPlan() : null;
}

// The five worker agents. Each reads context, asks the LLM what this member would write or do,
// then acts through the public API as that member.
@Injectable()
export class AgentsWorkersService {
  private readonly logger = new Logger(AgentsWorkersService.name);
  private admin;
  // Randomness for who replies and how they write; replaceable in tests.
  rng: () => number = Math.random;

  constructor(
    config: ConfigService,
    private readonly context: AgentsContextService,
    private readonly llm: AgentsLlmClient,
    private readonly api: ApiActor,
    @InjectQueue(AGENTS_QUEUE) private readonly queue: Queue,
    private readonly conductor: AgentsConductorService,
    private readonly onboarding?: AgentsOnboardingService,
    private readonly news?: AgentsNewsService,
    private readonly critic?: AgentsCriticService,
  ) {
    this.admin = supabaseAdmin(config);
  }

  async run(job: AgentJob, settings: AgentsSettings): Promise<void> {
    switch (job.agent) {
      case 'forum':
        return this.forum(job, settings);
      case 'nook':
        return this.nook(job, settings);
      case 'feed':
        return this.feed(job, settings);
      case 'conversation':
        return this.conversation(job, settings);
      case 'onboarding':
        if (!this.onboarding) throw new Error('Onboarding agent is not available');
        return this.onboarding.run(job, settings, this.log.bind(this));
      case 'engagement':
        return job.engage ? this.engageItem(job, settings) : this.engagement(job, settings);
    }
  }

  // Members who can still act today, optionally limited to a space, least-used this week first
  // (randomly, but weighted), so the same few accounts are not the ones always posting.
  private async eligible(settings: AgentsSettings, space: string | null, exclude: string[] = []) {
    const [cast, counts, week] = await Promise.all([this.context.loadCast(), this.context.actionsToday(), this.context.actionsRecent(7)]);
    const open = cast.filter(
      (m) =>
        this.context.canSee(m, space) &&
        !exclude.includes(m.id) &&
        (counts.get(m.id) ?? 0) < settings.max_per_persona,
    );
    return fairOrder(open, (m) => week.get(m.id) ?? 0, this.rng);
  }

  // Asks the model for new content, and once more if the draft retells something already posted.
  // `taken`: earlier posts on the same news story, held to a stricter "different take" standard.
  private async draft(
    prompt: { system: string; user: string },
    settings: AgentsSettings,
    textOf: (out: any) => { title?: string; body: string },
    recent: string[],
    taken: string[] = [],
    review?: { kind: CriticKind; ctx: CriticContext },
  ) {
    let out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm });
    const check = (o: any) => {
      const t = textOf(o);
      return { dup: nearDuplicate(t, recent) ?? similarTake(t, taken), newsy: newsyTell(`${t.title ?? ''}\n${t.body}`) };
    };
    let { dup, newsy } = check(out);
    if (dup || newsy) {
      const note = dup
        ? `Your first idea was too close to something already posted: "${dup.slice(0, 160)}". Write about a completely different situation, with a different person in your life and a different moment.`
        : `Your first draft read like commentary on the news ("${newsy}"). Write it as something from your own week, in your own words, the way a person posts.`;
      out = await this.llm.json<any>(prompt.system, `${prompt.user}\n\n${note}`, { prefer: settings.llm });
      ({ dup, newsy } = check(out));
    }
    if (dup || newsy || !review) return { out, dup, newsy, critic: null };

    // The editor reads it last; one rewrite with its note, then it passes or is held back.
    const critic = await this.critique(review.kind, () => textOf(out), review.ctx, settings, async (note) => {
      const next = await this.llm.json<any>(prompt.system, `${prompt.user}\n\n${note}`, { prefer: settings.llm });
      const again = check(next);
      if (again.dup || again.newsy) return false;
      out = next;
      return true;
    });
    return { out, dup, newsy, critic };
  }

  // Runs the critic on a draft. `rewrite` makes one new draft from the editor's note (false if
  // it couldn't). Null when the critic is off.
  private async critique(
    kind: CriticKind,
    text: () => { title?: string; body: string },
    ctx: CriticContext,
    settings: AgentsSettings,
    rewrite: (note: string) => Promise<boolean>,
  ): Promise<CriticOutcome | null> {
    if (!this.critic?.enabled(settings)) return null;
    try {
      const first = await this.critic.review(kind, text(), ctx, settings);
      if (first.ok) return { verdict: 'passed', scores: first.scores, notes: '' };
      const note = `An editor read your draft and sent it back: ${criticNotes(first)}. ${first.fix ? `What to change: ${first.fix}` : ''} Rewrite it so it makes one clear point, in plain words.`;
      if (!(await rewrite(note))) return { verdict: 'rejected', scores: first.scores, notes: criticNotes(first) };
      const second = await this.critic.review(kind, text(), ctx, settings);
      return second.ok
        ? { verdict: 'revised', scores: second.scores, notes: criticNotes(first) }
        : { verdict: 'rejected', scores: second.scores, notes: criticNotes(second) };
    } catch (error) {
      // Nothing goes live unchecked.
      return { verdict: 'unavailable', scores: null, notes: `Critic unavailable: ${String(error).slice(0, 200)}` };
    }
  }

  private where(space: string | null): string {
    return spaceLine(space, this.context.isStudentsSpace(space));
  }

  protected pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // How long follow-ups may take: the rest of a manual run's hour, or the given cap on a scheduled day.
  private windowFor(job: AgentJob, capMs: number): number {
    if (!job.manual) return capMs;
    return Math.max(MINUTE, (job.windowEndsAt ?? Date.now() + MANUAL_WINDOW_MS) - Date.now());
  }

  // Lines up people replying to a new thread over the following minutes and hours.
  private async queueReplies(job: AgentJob, settings: AgentsSettings, target: { type: ThreadType; id: string }, want: number, capMs: number) {
    const granted = await this.conductor.extraJobs(job, want, { agent: 'conversation', limit: settings.quotas.comments });
    for (const delay of followUpDelays(granted, this.windowFor(job, capMs), this.rng)) {
      const next: AgentJob = { runId: job.runId, agent: 'conversation', dryRun: job.dryRun, manual: job.manual, target, windowEndsAt: job.windowEndsAt };
      await this.queue.add('agent', next, { delay, ...JOB_OPTS });
    }
  }

  // 1. Forum agent: starts a topic in a forum the member belongs to.
  private async forum(job: AgentJob, settings: AgentsSettings) {
    // Quietest forums first, among those the cast can post in, so every forum keeps moving.
    const [forums, activity, cast] = await Promise.all([this.context.forums(), this.context.forumActivity(), this.context.loadCast()]);
    const reachable = forums.filter((f) => !skipsSpace(settings, f.space) && cast.some((m) => this.context.canSee(m, f.space)));
    let member: CastMember | null = null;
    let forum = null as (typeof forums)[number] | null;
    for (const candidate of rankForums(reachable, activity, this.rng).slice(0, 6)) {
      const people = await this.eligible(settings, candidate.space);
      if (people.length) {
        forum = candidate;
        member = people[0];
        break;
      }
    }
    if (!member || !forum) return this.log(job, null, 'create_topic', { status: 'skipped', error: 'No member can post in the chosen forums today' });

    const voice = await this.context.voiceCard(member);
    const recent = [...(await this.context.recentTopicTitles(forum.id)), ...(await this.context.recentCreations())];
    const news = (await this.news?.assign(settings, this.rng, `${personaContext(member)} ${forum.name} ${forum.description}`)) ?? null;
    const prompt = forumPrompt(
      member, voice, forum, this.where(forum.space), recent, pickStyle('topic', this.rng),
      news ? `${news.brief}
Keep it within this forum's purpose.` : '',
    );
    const { out, dup, newsy, critic } = await this.draft(
      prompt, settings, (o) => ({ title: o?.title, body: String(o?.content ?? '') }), recent, news?.taken,
      { kind: 'topic', ctx: { where: this.where(forum.space), purpose: `forum "${forum.name}": ${forum.description || 'general discussion'}`, persona: personaSummary(member) } },
    );
    if (dup) return this.log(job, member, 'create_topic', { status: 'skipped', targetType: 'forum', targetId: forum.id, error: `Too close to a recent post: ${dup.slice(0, 120)}` });
    if (newsy) return this.log(job, member, 'create_topic', { status: 'skipped', targetType: 'forum', targetId: forum.id, error: `Read like news commentary twice: "${newsy}"`, newsTheme: news?.theme.title });
    if (heldBack(critic)) return this.log(job, member, 'create_topic', { status: 'skipped', targetType: 'forum', targetId: forum.id, error: `Critic: ${critic!.notes}`, preview: `${out?.title}: ${out?.content}`, newsTheme: news?.theme.title, ...criticFields(critic) });
    const body: Record<string, unknown> = {
      title: clip(humanize(out?.title), 200),
      content: clip(humanize(out?.content), 5000),
      forumId: forum.id,
      tags: tagsOf(out?.tags, 4),
      isAnonymous: out?.anonymous !== false,
    };
    if (forum.isOtherTopics && out?.label) body.label = clip(out.label, 40);
    if (!body.title || !body.content) throw new Error('The model returned an empty topic');

    if (job.dryRun) return this.log(job, member, 'create_topic', { status: 'dry_run', targetType: 'forum', targetId: forum.id, preview: `${body.title}: ${body.content}`, newsTheme: news?.theme.title, ...criticFields(critic) });
    // Company and Students forums need membership first, as in the app.
    if (forum.space) await this.api.call(member, 'POST', `/forum/${forum.id}/join`).catch(() => undefined);
    const created = await this.api.call(member, 'POST', '/forum/topics', body);
    const topicId = idOf(created);
    await this.log(job, member, 'create_topic', { status: 'done', targetType: 'forum', targetId: forum.id, createdType: 'topic', createdId: topicId, preview: news ? `${body.title}: ${body.content}` : String(body.title), newsTheme: news?.theme.title, newsMode: news?.mode, ...criticFields(critic) });
    if (topicId) await this.queueReplies(job, settings, { type: 'topic', id: topicId }, 1 + Math.floor(this.rng() * 4), FOLLOW_UP_CAP_MS);
  }

  // 2. Nook agent: opens a Nook lasting 1 to 24 hours; others drop in over its life. The creator's
  // description is the first message, so they never post again in their own room.
  private async nook(job: AgentJob, settings: AgentsSettings) {
    const cast = await this.context.loadCast();
    const companies = [...new Set(cast.map((m) => m.company).filter((c): c is string => !!c))];
    const hasStudents = cast.some((m) => m.isStudent);
    const roll = Math.random();
    const space = roll < 0.55 || !companies.length ? null : roll < 0.85 || !hasStudents ? pick(companies) : 'Students';
    const people = await this.eligible(settings, space);
    if (!people.length) return this.log(job, null, 'create_nook', { status: 'skipped', error: `No member can open a Nook in ${space ?? 'Global'} today` });
    const member = people[0];
    const hours = 1 + Math.floor(Math.random() * 24); // 1..24, never longer

    const voice = await this.context.voiceCard(member);
    const recent = await this.context.recentCreations();
    const news = (await this.news?.assign(settings, this.rng, personaContext(member))) ?? null;
    const prompt = nookPrompt(
      member, voice, this.where(space), hours, recent, pickStyle('nook', this.rng), pickSubject(this.rng),
      news?.brief ?? '',
    );
    const { out, dup, newsy, critic } = await this.draft(
      prompt, settings, (o) => ({ title: o?.title, body: String(o?.description ?? '') }), recent, news?.taken,
      { kind: 'nook', ctx: { where: this.where(space), persona: personaSummary(member) } },
    );
    if (dup) return this.log(job, member, 'create_nook', { status: 'skipped', error: `Too close to a recent post: ${dup.slice(0, 120)}` });
    if (newsy) return this.log(job, member, 'create_nook', { status: 'skipped', error: `Read like news commentary twice: "${newsy}"`, newsTheme: news?.theme.title });
    if (heldBack(critic)) return this.log(job, member, 'create_nook', { status: 'skipped', error: `Critic: ${critic!.notes}`, preview: `${out?.title}: ${out?.description}`, newsTheme: news?.theme.title, ...criticFields(critic) });
    const urgency = ['low', 'medium', 'high'].includes(out?.urgency) ? out.urgency : 'medium';
    const body = {
      title: clip(humanize(out?.title), 200),
      description: clip(humanize(out?.description), 2000),
      urgency,
      scope: space ? 'company' : 'global',
      audience: !space ? 'everyone' : this.context.isStudentsSpace(space) ? 'students' : 'company',
      hashtags: tagsOf(out?.hashtags, 4),
      expiresInHours: hours,
    };
    if (!body.title || !body.description) throw new Error('The model returned an empty Nook');

    if (job.dryRun) return this.log(job, member, 'create_nook', { status: 'dry_run', preview: `${body.title} (${hours}h): ${body.description}`, newsTheme: news?.theme.title, ...criticFields(critic) });
    const created = await this.api.call(member, 'POST', '/nooks', body);
    const nookId = idOf(created);
    await this.log(job, member, 'create_nook', { status: 'done', createdType: 'nook', createdId: nookId, preview: news ? `${body.title} (${hours}h): ${body.description}` : `${body.title} (${hours}h)`, newsTheme: news?.theme.title, newsMode: news?.mode, ...criticFields(critic) });
    if (!nookId) return;
    // Others drop in over the Nook's life (at most 6 hours of it), before it disappears.
    const life = Math.max(10, Math.min(hours * 60 - 10, 6 * 60)) * MINUTE;
    await this.queueReplies(job, settings, { type: 'nook', id: nookId }, 2 + Math.floor(this.rng() * 4), life);
  }

  // 3. Feed agent: posts an update to Global or the member's company or Students space.
  private async feed(job: AgentJob, settings: AgentsSettings) {
    const people = await this.eligible(settings, null);
    if (!people.length) return this.log(job, null, 'create_post', { status: 'skipped', error: 'No member can post today' });
    const member = people[0];
    const roll = Math.random();
    const space = roll < 0.7 ? null : member.isStudent && roll > 0.9 ? 'Students' : member.company;
    const voice = await this.context.voiceCard(member);
    const recent = await this.context.recentCreations();
    const news = (await this.news?.assign(settings, this.rng, personaContext(member))) ?? null;
    const prompt = feedPrompt(
      member, voice, this.where(space), recent, pickStyle('post', this.rng), pickSubject(this.rng),
      news?.brief ?? '',
    );
    const { out, dup, newsy, critic } = await this.draft(
      prompt, settings, (o) => ({ body: String(o?.content ?? '') }), recent, news?.taken,
      { kind: 'post', ctx: { where: this.where(space), persona: personaSummary(member) } },
    );
    if (dup) return this.log(job, member, 'create_post', { status: 'skipped', error: `Too close to a recent post: ${dup.slice(0, 120)}` });
    if (newsy) return this.log(job, member, 'create_post', { status: 'skipped', error: `Read like news commentary twice: "${newsy}"`, newsTheme: news?.theme.title });
    if (heldBack(critic)) return this.log(job, member, 'create_post', { status: 'skipped', error: `Critic: ${critic!.notes}`, preview: String(out?.content ?? ''), newsTheme: news?.theme.title, ...criticFields(critic) });
    const body = {
      content: clip(humanize(out?.content), 5000),
      visibility: space ? 'company' : 'global',
      audience: !space ? 'everyone' : this.context.isStudentsSpace(space) ? 'students' : 'company',
      isAnonymous: out?.anonymous === true,
      tags: tagsOf(out?.tags, 3),
    };
    if (!body.content) throw new Error('The model returned an empty post');
    if (job.dryRun) return this.log(job, member, 'create_post', { status: 'dry_run', preview: body.content, newsTheme: news?.theme.title, ...criticFields(critic) });
    const created = await this.api.call(member, 'POST', '/feeds/posts', body);
    const postId = idOf(created);
    await this.log(job, member, 'create_post', { status: 'done', createdType: 'post', createdId: postId, preview: news ? body.content : body.content.slice(0, 200), newsTheme: news?.theme.title, newsMode: news?.mode, ...criticFields(critic) });
    if (postId) await this.queueReplies(job, settings, { type: 'post', id: postId }, 1 + Math.floor(this.rng() * 4), FOLLOW_UP_CAP_MS);
  }

  // 4. Conversation agent: replies to a topic, Nook or post, in context of the whole thread.
  private async conversation(job: AgentJob, settings: AgentsSettings) {
    const authors = await this.context.engageableAuthors(settings);
    let thread: Thread | null = null;
    if (job.target) {
      thread = await this.context.thread(job.target.type, job.target.id);
      if (!thread || !authors.has(thread.authorId)) return this.log(job, null, 'comment', { status: 'skipped', targetType: job.target.type, targetId: job.target.id, error: 'Thread is gone or not by a test account' });
      // Someone just spoke: come back a little later rather than pile on.
      if (isBusy(thread) && (job.deferred ?? 0) < 3) return this.deferReply(job);
    } else {
      const minAge = job.manual ? MIN_THREAD_AGE_MS.manual : MIN_THREAD_AGE_MS.schedule;
      const now = Date.now();
      let open = (await this.context.openThreads(authors)).filter(
        (t) => t.comments < THREAD_CAP[t.type] && !(now - t.createdAt < minAge),
      );
      for (let tries = 0; tries < 3 && open.length && !thread; tries++) {
        const choice = this.quietest(open);
        open = open.filter((t) => t !== choice);
        const candidate = await this.context.thread(choice.type, choice.id);
        if (candidate && authors.has(candidate.authorId) && !isBusy(candidate)) thread = candidate;
      }
      if (!thread) return this.log(job, null, 'comment', { status: 'skipped', error: 'No open thread is ready for a reply' });
    }

    const people = (await this.eligible(settings, thread.space)).map((m) => m.id);
    const plan = chooseReply(thread, people, this.rng);
    if (!plan) return this.log(job, null, 'comment', { status: 'skipped', targetType: thread.type, targetId: thread.id, error: 'No member left to reply' });
    const member = (await this.context.loadCast()).find((m) => m.id === plan.memberId);
    if (!member) return this.log(job, null, 'comment', { status: 'skipped', targetType: thread.type, targetId: thread.id, error: 'Replier is no longer available' });

    const voice = await this.context.voiceCard(member);
    const prompt = commentPrompt(member, voice, thread, plan, pickStyle('comment', this.rng));
    const write = (note = '') =>
      this.llm.json<any>(prompt.system, note ? `${prompt.user}\n\n${note}` : prompt.user, { prefer: settings.llm, maxTokens: 400 });
    let out = await write();
    const names = [...new Set(thread.comments.map((c) => c.username))];
    const contentOf = (o: any) => clip(humanize(o?.content, names), thread.type === 'topic' ? 1000 : 2000);
    let content = contentOf(out);
    if (!content) throw new Error('The model returned an empty reply');

    const critic = await this.critique(
      'reply',
      () => ({ body: content }),
      {
        where: thread.where,
        persona: personaSummary(member),
        thread: { title: thread.title || undefined, content: thread.content, replyingTo: plan.parent?.content },
      },
      settings,
      async (note) => {
        const next = await write(note);
        const text = contentOf(next);
        if (!text) return false;
        out = next;
        content = text;
        return true;
      },
    );
    if (heldBack(critic)) {
      return this.log(job, member, 'comment', { status: 'skipped', targetType: thread.type, targetId: thread.id, error: `Critic: ${critic!.notes}`, preview: content, ...criticFields(critic) });
    }

    let parent = plan.parent;
    if (plan.mode === 'new') {
      const raw = out?.reply_to;
      const i = raw === null || raw === undefined || raw === '' || raw === 'null' ? NaN : Number(raw);
      parent = Number.isInteger(i) && plan.allowed.includes(i) ? thread.comments[i] : null;
    }
    // Last line of defence: never under your own words, never a second top-level comment.
    if (!replyAllowed(thread, member.id, parent)) {
      return this.log(job, member, 'comment', { status: 'skipped', targetType: thread.type, targetId: thread.id, error: `Blocked a reply to own content (${plan.mode})` });
    }

    const preview = `[${plan.mode}${parent ? ` → ${parent.username}` : ''}] ${content}`;
    if (job.dryRun) return this.log(job, member, 'comment', { status: 'dry_run', targetType: thread.type, targetId: thread.id, preview, ...criticFields(critic) });
    const parentId = parent?.id;
    let created: any;
    if (thread.type === 'topic') {
      // In a company or Students forum, people join before they take part, as in the app.
      if (thread.space && thread.forumId && !(await this.context.isForumMember(member.id, thread.forumId))) {
        await this.api.call(member, 'POST', `/forum/${thread.forumId}/join`).catch(() => undefined);
      }
      created = await this.api.call(member, 'POST', '/forum/comments', { topicId: thread.id, content, parentCommentId: parentId, isAnonymous: chance(0.6) });
    } else if (thread.type === 'nook') {
      created = await this.api.call(member, 'POST', `/nooks/${thread.id}/messages`, { content, parent_message_id: parentId, is_anonymous: true });
    } else {
      created = await this.api.call(member, 'POST', `/feeds/post/${thread.id}/comments`, { content, parentCommentId: parentId, isAnonymous: chance(0.3) });
    }
    await this.log(job, member, 'comment', { status: 'done', targetType: thread.type, targetId: thread.id, createdType: `${thread.type}_comment`, createdId: idOf(created), preview: preview.slice(0, 200), ...criticFields(critic) });
  }

  // Quieter threads get more attention, as in real communities.
  private quietest<T extends { comments: number }>(open: T[]): T {
    const weights = open.map((t) => 1 / (1 + t.comments));
    let r = Math.random() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < open.length; i++) {
      r -= weights[i];
      if (r <= 0) return open[i];
    }
    return open[open.length - 1];
  }

  private async deferReply(job: AgentJob) {
    await this.conductor.extraJobs(job, 1);
    const delay = (4 + Math.floor(this.rng() * 9)) * MINUTE;
    await this.queue.add('agent', { ...job, deferred: (job.deferred ?? 0) + 1 }, { delay, ...JOB_OPTS });
  }

  // 5. Engagement agent: one member scrolls a few items and decides how to engage with each.
  // Each item is then carried out later as its own job, minutes apart, like real scrolling.
  private async engagement(job: AgentJob, settings: AgentsSettings) {
    const authors = await this.context.engageableAuthors(settings);
    const people = await this.eligible(settings, null);
    if (!people.length) return this.log(job, null, 'engage', { status: 'skipped', error: 'No member can act today' });
    const member = people[0];
    const visible = (await this.context.engageTargets(authors)).filter(
      (t) => t.authorId !== member.id && this.context.canSee(member, t.space),
    );
    // Items and authors this member already engaged (follows are logged against the author).
    const done = await this.context.alreadyDone(member.id, [
      ...new Set([...visible.map((t) => t.id), ...visible.map((t) => t.authorId)]),
    ]);
    const fresh = visible.filter((t) => !done.has(`${t.id}:react`));
    const items = fresh.sort(() => Math.random() - 0.5).slice(0, ENGAGE_BATCH);
    if (!items.length) return this.log(job, member, 'engage', { status: 'skipped', error: 'Nothing new to engage with' });

    const voice = await this.context.voiceCard(member);
    const prompt = engagePrompt(member, voice, items);
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm, temperature: 0.7, maxTokens: 700 });
    const decisions: any[] = Array.isArray(out?.decisions) ? out.decisions : [];
    const planned: EngageAct[] = [];
    for (const d of decisions) {
      const item = items[Number(d?.i)];
      if (!item) continue;
      const act: EngageAct = {
        memberId: member.id,
        item: { kind: item.kind, id: item.id, authorId: item.authorId, text: item.text.slice(0, 200) },
        reaction: REACTIONS[item.kind].includes(d?.reaction) ? d.reaction : null,
        like: d?.like === true,
        bookmark: d?.bookmark === true,
        follow: d?.follow === true,
        join: d?.join === true,
      };
      const acts = actsFor(act, done);
      if (!acts.length) continue;
      if (job.dryRun) {
        for (const a of acts) {
          await this.log(job, member, a.action, { status: 'dry_run', targetType: item.kind, targetId: a.action === 'follow' ? item.authorId : item.id, preview: `${a.action}${a.action === 'react' ? ` (${act.reaction})` : ''} on: ${item.text.slice(0, 120)}` });
        }
        continue;
      }
      planned.push(act);
    }
    if (!planned.length) return;

    await this.conductor.extraJobs(job, planned.length);
    // A scrolling session: the first item soon, the next ones a minute to 12 minutes apart.
    let at = (0.3 + 4.7 * this.rng()) * MINUTE;
    const delays = planned.map(() => {
      const d = at;
      at += (1 + 11 * this.rng()) * MINUTE;
      return d;
    });
    const room = this.windowFor(job, FOLLOW_UP_CAP_MS);
    const last = delays[delays.length - 1];
    const scale = last > room ? (room * 0.95) / last : 1;
    for (let i = 0; i < planned.length; i++) {
      const next: AgentJob = { runId: job.runId, agent: 'engagement', dryRun: false, manual: job.manual, engage: planned[i], windowEndsAt: job.windowEndsAt };
      await this.queue.add('agent', next, { delay: Math.floor(delays[i] * scale), ...JOB_OPTS });
    }
  }

  // One item: view first, then react, like, bookmark or follow a few seconds apart.
  private async engageItem(job: AgentJob, settings: AgentsSettings) {
    const act = job.engage!;
    const member = (await this.context.loadCast()).find((m) => m.id === act.memberId);
    if (!member || act.item.authorId === member.id) {
      return this.log(job, null, 'engage', { status: 'skipped', targetType: act.item.kind, targetId: act.item.id, error: 'Member unavailable or own content' });
    }
    // Checked again now: toggles (like, bookmark, follow, join) would undo an earlier action.
    const done = await this.context.alreadyDone(member.id, [act.item.id, act.item.authorId]);
    const acts = actsFor(act, done);
    for (let i = 0; i < acts.length; i++) {
      const a = acts[i];
      if (i) await this.pause((3 + 17 * this.rng()) * 1000);
      const targetId = a.action === 'follow' ? act.item.authorId : act.item.id;
      // The daily cap is checked before every action, not just when the items were chosen: one
      // decision becomes several actions (view, react, like...) carried out later.
      if ((await this.context.actionsTodayFor(member.id)) >= settings.max_per_persona) {
        return this.log(job, member, 'engage', {
          status: 'skipped',
          targetType: act.item.kind,
          targetId: act.item.id,
          error: `Daily limit of ${settings.max_per_persona} reached; ${acts.length - i} action(s) not taken`,
        });
      }
      try {
        await this.api.call(member, a.method, a.path, a.body);
        await this.log(job, member, a.action, { status: 'done', targetType: act.item.kind, targetId, preview: a.action === 'react' ? act.reaction : null });
      } catch (error) {
        await this.log(job, member, a.action, { status: 'failed', targetType: act.item.kind, targetId, error: errorText(error) });
      }
    }
  }

  async log(
    job: AgentJob,
    member: Persona | null,
    action: string,
    entry: {
      status: 'done' | 'failed' | 'skipped' | 'dry_run';
      targetType?: string;
      targetId?: string | null;
      createdType?: string;
      createdId?: string | null;
      error?: string;
      preview?: string | null;
      // The News agent theme this creation was written around, if any.
      newsTheme?: string | null;
      newsMode?: string | null;
      // The quality critic: its verdict, scores and notes, when it read this.
      criticVerdict?: string;
      criticScores?: Record<string, number> | null;
      criticNotes?: string;
    },
  ) {
    const { error } = await this.admin.from('agent_actions').insert({
      run_id: job.runId,
      agent: job.agent,
      action,
      persona_id: member?.id ?? null,
      target_type: entry.targetType ?? null,
      target_id: entry.targetId ?? null,
      created_type: entry.createdType ?? null,
      created_id: entry.createdId ?? null,
      status: entry.status,
      error: entry.error ? entry.error.slice(0, 1000) : null,
      preview: entry.preview ? String(entry.preview).slice(0, 600) : null,
      ...(entry.newsTheme ? { news_theme: entry.newsTheme.slice(0, 200), news_mode: entry.newsMode ?? null } : {}),
      ...(entry.criticVerdict
        ? { critic_verdict: entry.criticVerdict, critic_scores: entry.criticScores ?? null, critic_notes: entry.criticNotes ? entry.criticNotes.slice(0, 500) : null }
        : {}),
    });
    if (error) this.logger.warn(`Could not log agent action: ${error.message}`);
  }
}

type ApiAct = { action: string; method: 'GET' | 'POST'; path: string; body?: unknown };

// The API calls one engagement decision turns into, minus anything already done.
export function actsFor(act: EngageAct, done: Set<string>): ApiAct[] {
  const { item, reaction } = act;
  const acts: ApiAct[] = [];
  const react = reaction && !done.has(`${item.id}:react`) ? reaction : null;
  if (item.kind === 'topic') {
    acts.push({ action: 'view', method: 'GET', path: `/forum/topics/${item.id}` });
    if (react) acts.push({ action: 'react', method: 'POST', path: '/forum/topics/reactions', body: { topicId: item.id, reactionType: react } });
    if (act.bookmark && !done.has(`${item.id}:bookmark`)) acts.push({ action: 'bookmark', method: 'POST', path: `/forum/topics/${item.id}/bookmark` });
  } else if (item.kind === 'post') {
    acts.push({ action: 'view', method: 'GET', path: `/feeds/posts/${item.id}` });
    if (act.like && !done.has(`${item.id}:like`)) acts.push({ action: 'like', method: 'POST', path: `/feeds/post/${item.id}/like` });
    if (react) acts.push({ action: 'react', method: 'POST', path: `/feeds/post/${item.id}/react`, body: { reactionType: react } });
    if (act.bookmark && !done.has(`${item.id}:bookmark`)) acts.push({ action: 'bookmark', method: 'POST', path: `/feeds/post/${item.id}/bookmark` });
  } else if (item.kind === 'nook') {
    if (act.join && !done.has(`${item.id}:join`)) acts.push({ action: 'join', method: 'POST', path: `/nooks/${item.id}/members/join`, body: { is_anonymous: true } });
    if (react) acts.push({ action: 'react', method: 'POST', path: `/nooks/${item.id}/reactions`, body: { reaction_type: react } });
  } else if (item.kind === 'nook_message') {
    if (react) acts.push({ action: 'react', method: 'POST', path: `/nooks/messages/${item.id}/reactions`, body: { reaction_type: react } });
  } else if (react) {
    acts.push({ action: 'react', method: 'POST', path: '/forum/comments/reactions', body: { commentId: item.id, reactionType: react } });
  }
  // A view alone is not worth a follow; a follow comes with some other engagement.
  if (act.follow && acts.some((a) => a.action !== 'view') && !done.has(`${item.authorId}:follow`)) {
    acts.push({ action: 'follow', method: 'POST', path: `/users/${item.authorId}/follow` });
  }
  return acts;
}

export function errorText(error: unknown): string {
  if (error instanceof ApiActionError) return `API ${error.status}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
