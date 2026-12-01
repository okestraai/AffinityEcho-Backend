import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { supabaseAdmin } from '../../database/supabase.client';
import { AgentsContextService, CastMember, ThreadType } from './agents-context.service';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor, ApiActionError } from './api-actor';
import { AgentsSettings } from './agents-settings';
import { AGENTS_QUEUE, AgentJob, ENGAGE_BATCH } from './agents.constants';
import { AgentsConductorService } from './agents-conductor.service';
import {
  REACTIONS,
  commentPrompt,
  engagePrompt,
  feedPrompt,
  forumPrompt,
  nookPrompt,
  spaceLine,
} from './agents-prompts';

// How many replies a thread may get from agents before they leave it to grow on its own.
const THREAD_CAP: Record<ThreadType, number> = { topic: 14, nook: 24, post: 10 };

const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)];
const chance = (p: number) => Math.random() < p;
const clip = (s: unknown, n: number) => String(s ?? '').trim().slice(0, n);
const tagsOf = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : [])
    .map((t) => String(t).toLowerCase().replace(/[^a-z0-9-]/g, ''))
    .filter(Boolean)
    .slice(0, max);

// The id of what an API call created, whatever shape the endpoint answers with.
export function idOf(result: any): string | null {
  if (!result || typeof result !== 'object') return null;
  if (typeof result.id === 'string') return result.id;
  for (const key of ['topic', 'nook', 'post', 'comment', 'message', 'data']) {
    if (typeof result[key]?.id === 'string') return result[key].id;
  }
  return null;
}

// The five worker agents. Each reads context, asks the LLM what this member would write or do,
// then acts through the public API as that member.
@Injectable()
export class AgentsWorkersService {
  private readonly logger = new Logger(AgentsWorkersService.name);
  private admin;

  constructor(
    config: ConfigService,
    private readonly context: AgentsContextService,
    private readonly llm: AgentsLlmClient,
    private readonly api: ApiActor,
    @InjectQueue(AGENTS_QUEUE) private readonly queue: Queue,
    private readonly conductor: AgentsConductorService,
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
      case 'engagement':
        return this.engagement(job, settings);
    }
  }

  // Members who can still act today, optionally limited to a space.
  private async eligible(settings: AgentsSettings, space: string | null, exclude: string[] = []) {
    const [cast, counts] = await Promise.all([this.context.loadCast(), this.context.actionsToday()]);
    return cast.filter(
      (m) =>
        this.context.canSee(m, space) &&
        !exclude.includes(m.id) &&
        (counts.get(m.id) ?? 0) < settings.max_per_persona,
    );
  }

  private where(space: string | null): string {
    return spaceLine(space, this.context.isStudentsSpace(space));
  }

  // 1. Forum agent: starts a topic in a forum the member belongs to.
  private async forum(job: AgentJob, settings: AgentsSettings) {
    const forums = await this.context.forums();
    const pool = chance(0.3) ? forums.filter((f) => f.isOtherTopics) : forums.filter((f) => !f.isOtherTopics);
    let member: CastMember | null = null;
    let forum = null as (typeof forums)[number] | null;
    for (let i = 0; i < 6 && !member; i++) {
      forum = pick(pool.length ? pool : forums);
      const people = await this.eligible(settings, forum.space);
      if (people.length) member = pick(people);
    }
    if (!member || !forum) return this.log(job, null, 'create_topic', { status: 'skipped', error: 'No member can post in the chosen forums today' });

    const voice = await this.context.voiceCard(member);
    const prompt = forumPrompt(member, voice, forum, this.where(forum.space), await this.context.recentTopicTitles(forum.id));
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm });
    const body: Record<string, unknown> = {
      title: clip(out?.title, 200),
      content: clip(out?.content, 5000),
      forumId: forum.id,
      tags: tagsOf(out?.tags, 4),
      isAnonymous: out?.anonymous !== false,
    };
    if (forum.isOtherTopics && out?.label) body.label = clip(out.label, 40);
    if (!body.title || !body.content) throw new Error('The model returned an empty topic');

    if (job.dryRun) return this.log(job, member, 'create_topic', { status: 'dry_run', targetType: 'forum', targetId: forum.id, preview: `${body.title} — ${body.content}` });
    // Company and Students forums need membership first, as in the app.
    if (forum.space) await this.api.call(member, 'POST', `/forum/${forum.id}/join`).catch(() => undefined);
    const created = await this.api.call(member, 'POST', '/forum/topics', body);
    await this.log(job, member, 'create_topic', { status: 'done', targetType: 'forum', targetId: forum.id, createdType: 'topic', createdId: idOf(created), preview: String(body.title) });
  }

  // 2. Nook agent: opens a Nook lasting 1 to 24 hours and lines up others to talk in it.
  private async nook(job: AgentJob, settings: AgentsSettings) {
    const cast = await this.context.loadCast();
    const companies = [...new Set(cast.map((m) => m.company).filter((c): c is string => !!c))];
    const hasStudents = cast.some((m) => m.isStudent);
    const roll = Math.random();
    const space = roll < 0.55 || !companies.length ? null : roll < 0.85 || !hasStudents ? pick(companies) : 'Students';
    const people = await this.eligible(settings, space);
    if (!people.length) return this.log(job, null, 'create_nook', { status: 'skipped', error: `No member can open a Nook in ${space ?? 'Global'} today` });
    const member = pick(people);
    const hours = 1 + Math.floor(Math.random() * 24); // 1..24, never longer

    const voice = await this.context.voiceCard(member);
    const prompt = nookPrompt(member, voice, this.where(space), hours, await this.context.recentNookTitles());
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm });
    const urgency = ['low', 'medium', 'high'].includes(out?.urgency) ? out.urgency : 'medium';
    const body = {
      title: clip(out?.title, 200),
      description: clip(out?.description, 2000),
      urgency,
      scope: space ? 'company' : 'global',
      audience: !space ? 'everyone' : this.context.isStudentsSpace(space) ? 'students' : 'company',
      hashtags: tagsOf(out?.hashtags, 4),
      expiresInHours: hours,
    };
    const opener = clip(out?.opener, 1000);
    if (!body.title || !body.description) throw new Error('The model returned an empty Nook');

    if (job.dryRun) return this.log(job, member, 'create_nook', { status: 'dry_run', preview: `${body.title} (${hours}h) — ${body.description} | ${opener}` });
    const created = await this.api.call(member, 'POST', '/nooks', body);
    const nookId = idOf(created);
    await this.log(job, member, 'create_nook', { status: 'done', createdType: 'nook', createdId: nookId, preview: `${body.title} (${hours}h)` });
    if (!nookId) return;
    if (opener) {
      const msg = await this.api.call(member, 'POST', `/nooks/${nookId}/messages`, { content: opener, is_anonymous: true });
      await this.log(job, member, 'nook_message', { status: 'done', targetType: 'nook', targetId: nookId, createdType: 'nook_message', createdId: idOf(msg), preview: opener });
    }
    // Others drop in over the Nook's life, before it disappears.
    const followUps = 2 + Math.floor(Math.random() * 4);
    if (job.manual) await this.conductor.addJobs(job.runId, followUps);
    const window = Math.max(10, Math.min(hours * 60 - 10, 6 * 60)) * 60 * 1000;
    for (let i = 0; i < followUps; i++) {
      await this.queue.add(
        'agent',
        { ...job, agent: 'conversation', target: { type: 'nook', id: nookId } } as AgentJob,
        { delay: Math.floor(((i + 1) / (followUps + 1)) * window * (0.7 + Math.random() * 0.6)), removeOnComplete: 500, removeOnFail: 500 },
      );
    }
  }

  // 3. Feed agent: posts an update to Global or the member's company or Students space.
  private async feed(job: AgentJob, settings: AgentsSettings) {
    const people = await this.eligible(settings, null);
    if (!people.length) return this.log(job, null, 'create_post', { status: 'skipped', error: 'No member can post today' });
    const member = pick(people);
    const roll = Math.random();
    const space = roll < 0.7 ? null : member.isStudent && roll > 0.9 ? 'Students' : member.company;
    const voice = await this.context.voiceCard(member);
    const prompt = feedPrompt(member, voice, this.where(space), await this.context.recentPostSnippets());
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm });
    const body = {
      content: clip(out?.content, 5000),
      visibility: space ? 'company' : 'global',
      audience: !space ? 'everyone' : this.context.isStudentsSpace(space) ? 'students' : 'company',
      isAnonymous: out?.anonymous === true,
      tags: tagsOf(out?.tags, 3),
    };
    if (!body.content) throw new Error('The model returned an empty post');
    if (job.dryRun) return this.log(job, member, 'create_post', { status: 'dry_run', preview: body.content });
    const created = await this.api.call(member, 'POST', '/feeds/posts', body);
    await this.log(job, member, 'create_post', { status: 'done', createdType: 'post', createdId: idOf(created), preview: body.content.slice(0, 200) });
  }

  // 4. Conversation agent: replies to a topic, Nook or post, in context of the whole thread.
  private async conversation(job: AgentJob, settings: AgentsSettings) {
    const authors = await this.context.engageableAuthors(settings);
    let target = job.target;
    if (!target) {
      const open = (await this.context.openThreads(authors)).filter((t) => t.comments < THREAD_CAP[t.type]);
      if (!open.length) return this.log(job, null, 'comment', { status: 'skipped', error: 'No open threads to reply to' });
      // Quieter threads get more attention, as in real communities.
      const weights = open.map((t) => 1 / (1 + t.comments));
      let r = Math.random() * weights.reduce((a, b) => a + b, 0);
      target = open[open.length - 1];
      for (let i = 0; i < open.length; i++) {
        r -= weights[i];
        if (r <= 0) {
          target = open[i];
          break;
        }
      }
    }
    const thread = await this.context.thread(target!.type, target!.id);
    if (!thread || !authors.has(thread.authorId)) return this.log(job, null, 'comment', { status: 'skipped', targetType: target!.type, targetId: target!.id, error: 'Thread is gone or not by a test account' });

    const said = new Set(thread.comments.map((c) => c.userId));
    let people = await this.eligible(settings, thread.space, [thread.authorId, ...said]);
    if (!people.length) people = await this.eligible(settings, thread.space, [thread.authorId]);
    if (!people.length) return this.log(job, null, 'comment', { status: 'skipped', targetType: thread.type, targetId: thread.id, error: 'No member left to reply' });
    const member = pick(people);
    const voice = await this.context.voiceCard(member);
    const prompt = commentPrompt(member, voice, thread);
    const out = await this.llm.json<any>(prompt.system, prompt.user, { prefer: settings.llm, maxTokens: 400 });
    const content = clip(out?.content, thread.type === 'topic' ? 1000 : 2000);
    if (!content) throw new Error('The model returned an empty reply');
    const replyTo = Number.isInteger(out?.reply_to) ? thread.comments[out.reply_to] : undefined;
    const parentId = replyTo && replyTo.userId !== member.id ? replyTo.id : undefined;

    if (job.dryRun) return this.log(job, member, 'comment', { status: 'dry_run', targetType: thread.type, targetId: thread.id, preview: content });
    let created: any;
    if (thread.type === 'topic') {
      created = await this.api.call(member, 'POST', '/forum/comments', { topicId: thread.id, content, parentCommentId: parentId, isAnonymous: chance(0.6) });
    } else if (thread.type === 'nook') {
      created = await this.api.call(member, 'POST', `/nooks/${thread.id}/messages`, { content, parent_message_id: parentId, is_anonymous: true });
    } else {
      created = await this.api.call(member, 'POST', `/feeds/post/${thread.id}/comments`, { content, parentCommentId: parentId, isAnonymous: chance(0.3) });
    }
    await this.log(job, member, 'comment', { status: 'done', targetType: thread.type, targetId: thread.id, createdType: `${thread.type}_comment`, createdId: idOf(created), preview: content.slice(0, 200) });
  }

  // 5. Engagement agent: one member reacts, likes, bookmarks, follows and joins across a few items.
  private async engagement(job: AgentJob, settings: AgentsSettings) {
    const authors = await this.context.engageableAuthors(settings);
    const people = await this.eligible(settings, null);
    if (!people.length) return this.log(job, null, 'engage', { status: 'skipped', error: 'No member can act today' });
    const member = pick(people);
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
    for (const d of decisions) {
      const item = items[Number(d?.i)];
      if (!item) continue;
      const acts: { action: string; method: 'GET' | 'POST'; path: string; body?: unknown }[] = [];
      const reaction = REACTIONS[item.kind].includes(d?.reaction) ? d.reaction : null;
      if (item.kind === 'topic') {
        acts.push({ action: 'view', method: 'GET', path: `/forum/topics/${item.id}` });
        if (reaction) acts.push({ action: 'react', method: 'POST', path: '/forum/topics/reactions', body: { topicId: item.id, reactionType: reaction } });
        if (d?.bookmark && !done.has(`${item.id}:bookmark`)) acts.push({ action: 'bookmark', method: 'POST', path: `/forum/topics/${item.id}/bookmark` });
      } else if (item.kind === 'post') {
        acts.push({ action: 'view', method: 'GET', path: `/feeds/posts/${item.id}` });
        if (d?.like && !done.has(`${item.id}:like`)) acts.push({ action: 'like', method: 'POST', path: `/feeds/post/${item.id}/like` });
        if (reaction) acts.push({ action: 'react', method: 'POST', path: `/feeds/post/${item.id}/react`, body: { reactionType: reaction } });
        if (d?.bookmark && !done.has(`${item.id}:bookmark`)) acts.push({ action: 'bookmark', method: 'POST', path: `/feeds/post/${item.id}/bookmark` });
      } else if (item.kind === 'nook') {
        if (d?.join && !done.has(`${item.id}:join`)) acts.push({ action: 'join', method: 'POST', path: `/nooks/${item.id}/members/join`, body: { is_anonymous: true } });
        if (reaction) acts.push({ action: 'react', method: 'POST', path: `/nooks/${item.id}/reactions`, body: { reaction_type: reaction } });
      } else if (item.kind === 'nook_message') {
        if (reaction) acts.push({ action: 'react', method: 'POST', path: `/nooks/messages/${item.id}/reactions`, body: { reaction_type: reaction } });
      } else if (reaction) {
        acts.push({ action: 'react', method: 'POST', path: '/forum/comments/reactions', body: { commentId: item.id, reactionType: reaction } });
      }
      if (d?.follow && !done.has(`${item.authorId}:follow`)) acts.push({ action: 'follow', method: 'POST', path: `/users/${item.authorId}/follow` });

      for (const a of acts) {
        const targetId = a.action === 'follow' ? item.authorId : item.id;
        if (job.dryRun) {
          await this.log(job, member, a.action, { status: 'dry_run', targetType: item.kind, targetId, preview: `${a.action}${reaction && a.action === 'react' ? ` (${reaction})` : ''} on: ${item.text.slice(0, 120)}` });
          continue;
        }
        try {
          await this.api.call(member, a.method, a.path, a.body);
          await this.log(job, member, a.action, { status: 'done', targetType: item.kind, targetId, preview: a.action === 'react' ? reaction : null });
        } catch (error) {
          await this.log(job, member, a.action, { status: 'failed', targetType: item.kind, targetId, error: errorText(error) });
        }
      }
    }
  }

  async log(
    job: AgentJob,
    member: CastMember | null,
    action: string,
    entry: {
      status: 'done' | 'failed' | 'skipped' | 'dry_run';
      targetType?: string;
      targetId?: string | null;
      createdType?: string;
      createdId?: string | null;
      error?: string;
      preview?: string | null;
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
    });
    if (error) this.logger.warn(`Could not log agent action: ${error.message}`);
  }
}

export function errorText(error: unknown): string {
  if (error instanceof ApiActionError) return `API ${error.status}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}
