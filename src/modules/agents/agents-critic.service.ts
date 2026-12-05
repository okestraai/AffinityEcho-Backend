import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { getPool } from '../../database/pg-client';
import { AgentsLlmClient } from './agents-llm.client';
import { AgentsContextService, CastMember, Thread, ThreadType } from './agents-context.service';
import { ApiActor, Persona } from './api-actor';
import { AgentsSettings, agentsSettings } from './agents-settings';
import { CriticContext, CriticKind, criticPrompt } from './agents-prompts';

export const CRITIC_DIMENSIONS = ['coherent', 'purpose', 'fit', 'human', 'safe'] as const;
export type CriticScores = Record<(typeof CRITIC_DIMENSIONS)[number], number>;

export interface CriticReview {
  ok: boolean;
  scores: CriticScores;
  issues: string[];
  fix: string;
}

// What happened to a draft: passed first time, passed after one rewrite, or held back.
export type CriticVerdict = 'passed' | 'revised' | 'rejected' | 'unavailable';

// The model only scores; this decides. Missing or odd scores count as 1, so a broken answer fails.
export function scoresOf(raw: any): CriticScores {
  const out = {} as CriticScores;
  for (const d of CRITIC_DIMENSIONS) {
    const n = Math.round(Number(raw?.[d]));
    out[d] = Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 1;
  }
  return out;
}

export function passes(scores: CriticScores, minCoherent = 4): boolean {
  return scores.safe === 5 && scores.coherent >= minCoherent && CRITIC_DIMENSIONS.every((d) => scores[d] >= 3);
}

export function criticNotes(review: Pick<CriticReview, 'issues' | 'scores'>): string {
  const low = CRITIC_DIMENSIONS.filter((d) => review.scores[d] < 4).map((d) => `${d} ${review.scores[d]}`);
  return [low.join(', '), ...review.issues].filter(Boolean).join('; ').slice(0, 500);
}

// The writer's role only: no names, companies or anything that identifies a member.
export function personaSummary(member: Pick<CastMember, 'jobTitle' | 'isStudent'>): string {
  const role = member.jobTitle?.trim() || 'a member';
  return member.isStudent ? `${role}, also a current student` : role;
}

const CREATIONS: Record<string, { kind: CriticKind; type: ThreadType }> = {
  topic: { kind: 'topic', type: 'topic' },
  nook: { kind: 'nook', type: 'nook' },
  post: { kind: 'post', type: 'post' },
};

export interface AuditItem {
  id: string;
  kind: CriticKind;
  preview: string;
  outcome: 'passed' | 'removed' | 'would_remove' | 'kept_member_replies' | 'gone' | 'error';
  notes?: string;
}

export interface AuditResult {
  apply: boolean;
  days: number;
  startedAt: string;
  finishedAt: string | null;
  checked: number;
  passed: number;
  removed: number;
  wouldRemove: number;
  keptForMembers: number;
  errors: number;
  items: AuditItem[];
}

const pool = async <T,>(items: T[], size: number, fn: (item: T) => Promise<void>) => {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
};

// Quality critic: an editor that reads what the agents write before it goes live, and audits
// what is already live, removing what doesn't make sense.
@Injectable()
export class AgentsCriticService {
  private readonly logger = new Logger(AgentsCriticService.name);
  private readonly off: boolean;
  private running = false;
  private last: AuditResult | null = null;

  constructor(
    config: ConfigService,
    private readonly llm: AgentsLlmClient,
    @Optional() private readonly context?: AgentsContextService,
    @Optional() private readonly api?: ApiActor,
  ) {
    this.off = String(config.get('AGENTS_CRITIC') ?? '').toLowerCase() === 'off';
  }

  enabled(settings: AgentsSettings): boolean {
    return !this.off && settings.critic?.enabled !== false;
  }

  // One review. Throws when no model answers; callers then hold the draft back.
  async review(kind: CriticKind, draft: { title?: string; body: string }, ctx: CriticContext, settings: AgentsSettings): Promise<CriticReview> {
    const prompt = criticPrompt(kind, draft, ctx);
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm, temperature: 0, maxTokens: 400 });
    const scores = scoresOf(out?.scores);
    return {
      ok: passes(scores, settings.critic?.min_coherent ?? 4),
      scores,
      issues: Array.isArray(out?.issues) ? out.issues.map((x: unknown) => String(x).slice(0, 200)).slice(0, 5) : [],
      fix: typeof out?.fix === 'string' ? out.fix.slice(0, 400) : '',
    };
  }

  // ── Audit of live agent content ─────────────────────────────────
  get status() {
    return { running: this.running, last: this.last };
  }

  // Starts an audit in the background; false when one is already running.
  startAudit(apply: boolean, days = 14): boolean {
    if (this.running) return false;
    this.audit(apply, days).catch((error) => this.logger.error(`Critic audit failed: ${String(error)}`));
    return true;
  }

  // Daily safety net over the last two days, removing failures.
  @Cron('0 0 11 * * *')
  async daily() {
    const settings = await agentsSettings();
    if (!settings.enabled || !this.enabled(settings)) return;
    if (!this.running) await this.audit(true, 2);
  }

  async audit(apply: boolean, days = 14): Promise<AuditResult> {
    if (!this.context || !this.api) throw new Error('Audit needs the agents context');
    this.running = true;
    const result: AuditResult = {
      apply, days, startedAt: new Date().toISOString(), finishedAt: null,
      checked: 0, passed: 0, removed: 0, wouldRemove: 0, keptForMembers: 0, errors: 0, items: [],
    };
    this.last = result;
    try {
      const settings = await agentsSettings();
      const cast = await this.context.loadCast();
      const seed = new Set(cast.map((m) => m.id));
      const byId = new Map(cast.map((m) => [m.id, m]));
      const { rows } = await getPool().query(
        `SELECT persona_id, created_type, created_id, target_type, target_id
           FROM agent_actions
          WHERE status = 'done' AND created_id IS NOT NULL
            AND created_type IN ('topic','nook','post','topic_comment','nook_comment','post_comment')
            AND created_at >= now() - make_interval(days => $1::int)
          ORDER BY created_at DESC`,
        [days],
      );
      // Threads first, so a removed thread's agent replies aren't reviewed for nothing.
      const ordered = [...rows].sort((a, b) => Number(a.created_type.includes('_')) - Number(b.created_type.includes('_')));
      const removedThreads = new Set<string>();
      for (const row of ordered) {
        try {
          const item = await this.auditOne(row, settings, seed, byId, apply, removedThreads);
          if (!item) continue;
          result.items.push(item);
          result.checked += 1;
          if (item.outcome === 'passed') result.passed += 1;
          else if (item.outcome === 'removed') result.removed += 1;
          else if (item.outcome === 'would_remove') result.wouldRemove += 1;
          else if (item.outcome === 'kept_member_replies') result.keptForMembers += 1;
        } catch (error) {
          result.errors += 1;
          this.logger.warn(`Critic audit item failed: ${String(error)}`);
        }
      }
      return result;
    } finally {
      result.finishedAt = new Date().toISOString();
      result.items = result.items.filter((i) => i.outcome !== 'passed').slice(0, 200);
      this.running = false;
    }
  }

  private async auditOne(
    row: { persona_id: string; created_type: string; created_id: string; target_type: string | null; target_id: string | null },
    settings: AgentsSettings,
    seed: Set<string>,
    byId: Map<string, CastMember>,
    apply: boolean,
    removedThreads: Set<string>,
  ): Promise<AuditItem | null> {
    const member = byId.get(row.persona_id);
    const creation = CREATIONS[row.created_type];
    const threadType = (creation?.type ?? row.target_type) as ThreadType;
    const threadId = creation ? row.created_id : row.target_id;
    if (!threadId || !['topic', 'nook', 'post'].includes(threadType)) return null;
    if (removedThreads.has(threadId)) return null;
    const thread = await this.context!.thread(threadType, threadId);
    if (!thread || !(await this.isLive(threadType, threadId))) return null;
    const persona = personaSummary(member ?? { jobTitle: '', isStudent: false });

    if (creation) {
      const draft = { title: thread.title || undefined, body: thread.content };
      const preview = `${draft.title ? `${draft.title}: ` : ''}${draft.body}`.slice(0, 300);
      const review = await this.review(creation.kind, draft, { where: thread.where, persona }, settings);
      if (review.ok) return { id: threadId, kind: creation.kind, preview, outcome: 'passed' };
      const notes = criticNotes(review);
      // Real members replied: their words stay, and the admin decides.
      if (thread.comments.some((c) => !seed.has(c.userId))) {
        return { id: threadId, kind: creation.kind, preview, outcome: 'kept_member_replies', notes };
      }
      if (!apply) return { id: threadId, kind: creation.kind, preview, outcome: 'would_remove', notes };
      const author = member ?? (await this.personaOf(thread.authorId));
      if (!author) return { id: threadId, kind: creation.kind, preview, outcome: 'error', notes: 'Author not found' };
      const path = threadType === 'topic' ? `/forum/topics/${threadId}` : threadType === 'nook' ? `/nooks/${threadId}` : `/feeds/posts/${threadId}`;
      await this.api!.call(author, 'DELETE', path);
      removedThreads.add(threadId);
      await this.logRemoval(author, creation.kind, threadId, notes);
      return { id: threadId, kind: creation.kind, preview, outcome: 'removed', notes };
    }

    // A reply: reviewed against the conversation it is part of.
    const comment = thread.comments.find((c) => c.id === row.created_id);
    if (!comment) return null;
    const parent = comment.parentId ? thread.comments.find((c) => c.id === comment.parentId) : undefined;
    const preview = comment.content.slice(0, 300);
    const review = await this.review(
      'reply',
      { body: comment.content },
      { where: thread.where, persona, thread: { title: thread.title || undefined, content: thread.content, replyingTo: parent?.content } },
      settings,
    );
    if (review.ok) return { id: comment.id, kind: 'reply', preview, outcome: 'passed' };
    const notes = criticNotes(review);
    if (thread.comments.some((c) => c.parentId === comment.id && !seed.has(c.userId))) {
      return { id: comment.id, kind: 'reply', preview, outcome: 'kept_member_replies', notes };
    }
    if (!apply) return { id: comment.id, kind: 'reply', preview, outcome: 'would_remove', notes };
    const author = member ?? (await this.personaOf(comment.userId));
    if (!author) return { id: comment.id, kind: 'reply', preview, outcome: 'error', notes: 'Author not found' };
    const path =
      threadType === 'topic' ? `/forum/comments/${comment.id}` : threadType === 'nook' ? `/nooks/${threadId}/messages/${comment.id}` : `/feeds/comments/${comment.id}`;
    await this.api!.call(author, 'DELETE', path);
    await this.logRemoval(author, 'reply', comment.id, notes);
    return { id: comment.id, kind: 'reply', preview, outcome: 'removed', notes };
  }

  // Deleted, archived or closed content is left alone.
  private async isLive(type: ThreadType, id: string): Promise<boolean> {
    const sql =
      type === 'topic'
        ? `SELECT 1 FROM forum_topics WHERE id = $1 AND coalesce(is_deleted, false) = false`
        : type === 'nook'
          ? `SELECT 1 FROM nooks WHERE id = $1 AND is_active = true AND expires_at > now()`
          : `SELECT 1 FROM feed_posts WHERE id = $1 AND coalesce(is_archived, false) = false`;
    const { rows } = await getPool().query(sql, [id]);
    return rows.length > 0;
  }

  private async personaOf(userId: string): Promise<Persona | null> {
    const { rows } = await getPool().query(`SELECT id, email, username, country_code FROM user_profiles WHERE id = $1`, [userId]);
    const p = rows[0];
    return p ? { id: p.id, email: p.email, username: p.username, country: p.country_code ?? null } : null;
  }

  private async logRemoval(author: Persona, kind: CriticKind, id: string, notes: string) {
    await getPool()
      .query(
        `INSERT INTO agent_actions (agent, action, persona_id, created_type, created_id, status, error, critic_verdict, critic_notes)
         VALUES ('critic', 'remove', $1, $2, $3, 'done', $4, 'rejected', $4)`,
        [author.id, kind, id, notes],
      )
      .catch((error: unknown) => this.logger.warn(`Could not log a removal: ${String(error)}`));
  }
}
