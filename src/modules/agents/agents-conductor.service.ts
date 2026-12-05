import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Cron } from '@nestjs/schedule';
import { Queue } from 'bullmq';
import { supabaseAdmin } from '../../database/supabase.client';
import { getPool } from '../../database/pg-client';
import {
  AGENT_NAMES,
  AgentName,
  AgentQuotas,
  agentsSettings,
} from './agents-settings';
import {
  AGENTS_QUEUE,
  AgentJob,
  ENGAGE_BATCH,
  MANUAL_CREATE_WINDOW_MS,
  MANUAL_WINDOW_MS,
} from './agents.constants';

// Which daily quota each agent spends.
export const QUOTA_OF: Record<AgentName, keyof AgentQuotas> = {
  forum: 'topics',
  nook: 'nooks',
  feed: 'posts',
  conversation: 'comments',
  engagement: 'engagements',
  onboarding: 'accounts',
};

// Activity through the day, by UTC hour (members are mostly in the US): quiet overnight,
// busier from late morning and through the evening.
export const HOUR_WEIGHTS = [5, 4, 3, 2, 1, 1, 1, 1, 1, 2, 3, 4, 5, 6, 7, 7, 7, 7, 8, 8, 8, 8, 7, 6];

// A "Run now" or "Dry run" is a small sample, not a whole day.
export const MANUAL_BATCH: AgentQuotas = { topics: 2, nooks: 1, posts: 2, comments: 5, engagements: 10, accounts: 1 };

// Share of a day's activity due by the end of the given UTC hour.
export function dueShare(hour: number): number {
  const total = HOUR_WEIGHTS.reduce((a, b) => a + b, 0);
  return HOUR_WEIGHTS.slice(0, hour + 1).reduce((a, b) => a + b, 0) / total;
}

// Jobs needed to bring an agent up to what is due by now.
export function jobsDue(agent: AgentName, quota: number, hour: number, alreadyQueued: number): number {
  const due = Math.round(quota * dueShare(hour));
  const missing = due - alreadyQueued;
  if (missing <= 0) return 0;
  return agent === 'engagement' ? Math.ceil(missing / ENGAGE_BATCH) : missing;
}

// Agents that start threads; they go first in a manual run so replies can follow inside the hour.
const CREATORS: AgentName[] = ['forum', 'nook', 'feed'];

// When a manual-run job starts, in ms from now: creators in the first 40 minutes, the rest across the hour.
export function manualOffset(agent: AgentName, rng: () => number = Math.random): number {
  if (CREATORS.includes(agent)) return Math.floor(rng() * MANUAL_CREATE_WINDOW_MS);
  const from = 5 * 60 * 1000;
  return from + Math.floor(rng() * (MANUAL_WINDOW_MS - from));
}

// The orchestrator: plans each day, spreads the work over human-like hours, and keeps runs honest.
@Injectable()
export class AgentsConductorService {
  private readonly logger = new Logger(AgentsConductorService.name);
  private admin;

  constructor(
    config: ConfigService,
    @InjectQueue(AGENTS_QUEUE) private readonly queue: Queue,
  ) {
    this.admin = supabaseAdmin(config);
  }

  // Every hour: top up what's due so far today. Nothing happens while agents are off.
  @Cron('2 * * * *')
  async hourly() {
    try {
      const settings = await agentsSettings();
      await this.closeFinishedDays();
      if (!settings.enabled) return;
      await this.topUp();
    } catch (error: any) {
      this.logger.error(`Agents hourly tick failed: ${error?.message}`);
    }
  }

  async topUp() {
    const settings = await agentsSettings();
    const run = await this.todayRun();
    const hour = new Date().getUTCHours();
    const queued: Record<string, number> = { ...(run.plan?.queued ?? {}) };
    let added = 0;
    for (const agent of AGENT_NAMES) {
      if (!settings.agents[agent]) continue;
      const jobs = jobsDue(agent, settings.quotas[QUOTA_OF[agent]], hour, queued[agent] ?? 0);
      for (let i = 0; i < jobs; i++) {
        // Anywhere in the hour, to the millisecond, so no two items share a time.
        await this.enqueue({ runId: run.id, agent, dryRun: false, manual: false }, Math.floor(Math.random() * 60 * 60 * 1000));
      }
      if (jobs) await this.noteQueued(run.id, agent, jobs * (agent === 'engagement' ? ENGAGE_BATCH : 1));
      added += jobs;
    }
    const planned = Object.fromEntries(AGENT_NAMES.map((a) => [a, settings.agents[a] ? settings.quotas[QUOTA_OF[a]] : 0]));
    await getPool().query(
      `UPDATE agent_runs SET plan = jsonb_set(coalesce(plan, '{}'::jsonb), '{planned}', $2::jsonb) WHERE id = $1`,
      [run.id, JSON.stringify(planned)],
    );
    if (added) this.logger.log(`Agents: queued ${added} jobs for the ${hour}:00 UTC hour`);
  }

  // "Run now" / "Dry run": a small sample, spread over about an hour. Works even while the daily
  // schedule is off, so admins can try the agents first.
  async runNow(options: { dryRun?: boolean; quotas?: Partial<AgentQuotas> }): Promise<string> {
    const settings = await agentsSettings();
    const quotas = { ...MANUAL_BATCH, ...(options.quotas ?? {}) };
    const dryRun = !!options.dryRun;
    let jobs = 0;
    const planned: Record<string, number> = {};
    const { data: run, error } = await this.admin
      .from('agent_runs')
      .insert({ trigger: 'manual', dry_run: dryRun, status: 'running', plan: {} })
      .select('id')
      .single();
    if (error || !run) throw new Error(error?.message ?? 'Could not start a run');
    const windowEndsAt = Date.now() + MANUAL_WINDOW_MS;
    for (const agent of AGENT_NAMES) {
      if (!settings.agents[agent]) continue;
      const n = Math.max(0, Math.min(50, Math.floor(quotas[QUOTA_OF[agent]] ?? 0)));
      planned[agent] = n;
      const count = agent === 'engagement' ? Math.ceil(n / ENGAGE_BATCH) : n;
      for (let i = 0; i < count; i++) {
        await this.enqueue({ runId: run.id, agent, dryRun, manual: true, windowEndsAt }, manualOffset(agent));
        jobs++;
      }
    }
    await this.admin.from('agent_runs').update({ plan: { planned, jobs_total: jobs, jobs_done: 0 } }).eq('id', run.id);
    if (!jobs) await this.finish(run.id, 'done');
    return run.id;
  }

  private async enqueue(job: AgentJob, delay: number) {
    await this.queue.add('agent', job, { delay, removeOnComplete: 500, removeOnFail: 500 });
  }

  // Today's scheduled run, started on the first tick of the day.
  private async todayRun(): Promise<{ id: string; plan: any }> {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const { data } = await this.admin
      .from('agent_runs')
      .select('id, plan')
      .eq('trigger', 'schedule')
      .gte('started_at', since.toISOString())
      .order('started_at', { ascending: false })
      .limit(1);
    if (data?.[0]) return data[0];
    const { data: created, error } = await this.admin
      .from('agent_runs')
      .insert({ trigger: 'schedule', status: 'running', plan: {} })
      .select('id, plan')
      .single();
    if (error || !created) throw new Error(error?.message ?? 'Could not start today\'s run');
    return created;
  }

  // Scheduled runs from earlier days are complete.
  private async closeFinishedDays() {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    await this.admin
      .from('agent_runs')
      .update({ status: 'done', finished_at: new Date().toISOString() })
      .eq('trigger', 'schedule')
      .eq('status', 'running')
      .lt('started_at', since.toISOString());
  }

  // Counts a finished job; a manual run is done when all its jobs are.
  async jobFinished(runId: string, manual: boolean) {
    if (!manual) return;
    const { rows } = await getPool().query(
      `UPDATE agent_runs
          SET plan = jsonb_set(plan, '{jobs_done}', to_jsonb(coalesce((plan->>'jobs_done')::int, 0) + 1))
        WHERE id = $1
        RETURNING status, (plan->>'jobs_done')::int AS done, (plan->>'jobs_total')::int AS total`,
      [runId],
    );
    const r = rows[0];
    if (r && r.status === 'running' && r.total !== null && r.done >= r.total) await this.finish(runId, 'done');
  }

  // Adds to a scheduled run's count of queued work, without overwriting a count written meanwhile.
  async noteQueued(runId: string, agent: AgentName, count: number) {
    await getPool().query(
      `UPDATE agent_runs
          SET plan = jsonb_set(coalesce(plan, '{}'::jsonb), '{queued}',
                coalesce(plan->'queued', '{}'::jsonb) || jsonb_build_object($2::text, coalesce((plan->'queued'->>$2)::int, 0) + $3::int))
        WHERE id = $1`,
      [runId, agent, count],
    );
  }

  // Follow-up jobs a worker wants to add (replies to a new thread, one job per engagement item).
  // Manual runs take them all; a scheduled day grants what is left of the quota, if one is given.
  async extraJobs(job: AgentJob, want: number, quota?: { agent: AgentName; limit: number }): Promise<number> {
    if (want <= 0) return 0;
    if (job.manual) {
      await this.addJobs(job.runId, want);
      return want;
    }
    if (!quota) return want;
    const { rows } = await getPool().query(
      `WITH cur AS (
         SELECT coalesce((plan->'queued'->>$2)::int, 0) AS q FROM agent_runs WHERE id = $1 FOR UPDATE
       ), g AS (SELECT q, LEAST($3::int, GREATEST(0, $4::int - q)) AS n FROM cur)
       UPDATE agent_runs
          SET plan = jsonb_set(coalesce(plan, '{}'::jsonb), '{queued}',
                coalesce(plan->'queued', '{}'::jsonb) || jsonb_build_object($2::text, (SELECT q + n FROM g)))
        WHERE id = $1
        RETURNING (SELECT n FROM g) AS granted`,
      [job.runId, quota.agent, want, quota.limit],
    );
    return Number(rows[0]?.granted ?? 0);
  }

  // Extra jobs a run picks up on the way (people dropping into a new Nook).
  async addJobs(runId: string, count: number) {
    await getPool().query(
      `UPDATE agent_runs
          SET plan = jsonb_set(plan, '{jobs_total}', to_jsonb(coalesce((plan->>'jobs_total')::int, 0) + $2))
        WHERE id = $1 AND trigger = 'manual'`,
      [runId, count],
    );
  }

  // Stops a run that keeps failing, so a broken model or endpoint doesn't hammer the API.
  async checkBreaker(runId: string): Promise<boolean> {
    const { rows } = await getPool().query(
      `SELECT count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status IN ('done', 'dry_run'))::int AS ok
         FROM agent_actions WHERE run_id = $1 AND created_at > now() - interval '1 hour'`,
      [runId],
    );
    const { failed, ok } = rows[0] ?? { failed: 0, ok: 0 };
    if (failed >= 15 && failed > ok) {
      await this.finish(runId, 'stopped', `Stopped after ${failed} failures in the last hour`);
      return true;
    }
    return false;
  }

  async finish(runId: string, status: 'done' | 'failed' | 'stopped', error?: string) {
    await getPool().query(
      `UPDATE agent_runs SET status = $2, finished_at = now(),
              errors = CASE WHEN $3::text IS NULL THEN errors ELSE array_append(errors, $3::text) END
        WHERE id = $1 AND status = 'running'`,
      [runId, status, error ?? null],
    );
  }

  async runStatus(runId: string): Promise<string | null> {
    const { data } = await this.admin.from('agent_runs').select('status').eq('id', runId).maybeSingle();
    return data?.status ?? null;
  }

  // Latest runs with what each agent did.
  async listRuns(limit = 10) {
    const { data: runs } = await this.admin
      .from('agent_runs')
      .select('id, trigger, dry_run, status, plan, errors, started_at, finished_at')
      .order('started_at', { ascending: false })
      .limit(Math.min(50, Math.max(1, limit)));
    const ids = (runs ?? []).map((r: any) => r.id);
    const counts: Record<string, Record<string, { planned: number; done: number; failed: number; skipped: number }>> = {};
    if (ids.length) {
      const { rows } = await getPool().query(
        `SELECT run_id, agent, status, count(*)::int AS n FROM agent_actions WHERE run_id = ANY($1) GROUP BY 1, 2, 3`,
        [ids],
      );
      for (const r of rows) {
        const run = (counts[r.run_id] ??= {});
        const c = (run[r.agent] ??= { planned: 0, done: 0, failed: 0, skipped: 0 });
        if (r.status === 'failed') c.failed += r.n;
        else if (r.status === 'skipped') c.skipped += r.n;
        else c.done += r.n;
      }
    }
    return (runs ?? []).map((r: any) => {
      const perAgent = Object.fromEntries(
        AGENT_NAMES.map((a) => [
          a,
          { ...(counts[r.id]?.[a] ?? { done: 0, failed: 0, skipped: 0 }), planned: Number(r.plan?.planned?.[a] ?? 0) },
        ]),
      );
      return {
        id: r.id,
        trigger: r.trigger,
        dry_run: r.dry_run,
        status: r.status,
        started_at: r.started_at,
        finished_at: r.finished_at,
        counts: perAgent,
        errors: r.errors ?? [],
      };
    });
  }

  // What a run did, newest first, with the account each action was taken as.
  async listActions(runId: string, limit = 50) {
    const { rows } = await getPool().query(
      `SELECT a.id, a.agent, a.action, a.target_type, a.created_id, a.status, a.error, a.preview, a.created_at, a.news_theme,
              a.critic_verdict, a.critic_scores, a.critic_notes,
              p.username AS persona_username
         FROM agent_actions a LEFT JOIN user_profiles p ON p.id = a.persona_id
        WHERE a.run_id = $1 ORDER BY a.created_at DESC LIMIT $2`,
      [runId, Math.min(200, Math.max(1, limit))],
    );
    return rows;
  }

}
