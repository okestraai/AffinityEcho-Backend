import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../database/supabase.client';
import { SpacesService } from '../spaces/spaces.service';
import { STUDENTS_SPACE } from '../spaces/spaces.constants';
import { AgentsLlmClient } from './agents-llm.client';
import { Persona } from './api-actor';
import { AgentsSettings } from './agents-settings';

// Seeded test accounts are recognised by their email, as they always have been.
export const SEED_EMAIL_PATTERN = '%+seed%';

// A test account with what the agents need to write as them.
export interface CastMember extends Persona {
  company: string | null;
  isStudent: boolean;
  spaces: string[];
  bio: string;
  jobTitle: string;
  interests: string[];
}

export interface ForumInfo {
  id: string;
  name: string;
  description: string;
  rules: string[];
  // Null for Global; otherwise the company or Students space.
  space: string | null;
  isOtherTopics: boolean;
}

export type ThreadType = 'topic' | 'nook' | 'post';

export interface ThreadComment {
  id: string;
  userId: string;
  username: string;
  content: string;
  parentId: string | null;
  // Epoch ms; undefined when unknown.
  createdAt?: number;
}

export interface Thread {
  type: ThreadType;
  id: string;
  authorId: string;
  title: string;
  content: string;
  // Null for Global / public content; otherwise its space.
  space: string | null;
  where: string;
  // Topics only: the forum it sits in.
  forumId?: string;
  createdAt?: number;
  comments: ThreadComment[];
}

const CAST_TTL_MS = 10 * 60 * 1000;
const msOf = (v: unknown): number => (v ? new Date(String(v)).getTime() : NaN);
const day = 24 * 60 * 60 * 1000;

// What the agents read: who can act, where, and what is already being said. Reads go to the
// database; every write goes through the public API (ApiActor).
@Injectable()
export class AgentsContextService {
  private readonly logger = new Logger(AgentsContextService.name);
  private admin;
  private cast: { at: number; members: CastMember[] } | null = null;

  constructor(
    config: ConfigService,
    private readonly spaces: SpacesService,
    private readonly llm: AgentsLlmClient,
  ) {
    this.admin = supabaseAdmin(config);
  }

  // Every active, onboarded seeded account with its spaces.
  async loadCast(): Promise<CastMember[]> {
    if (this.cast && Date.now() - this.cast.at < CAST_TTL_MS) return this.cast.members;
    const { data } = await this.admin
      .from('user_profiles')
      .select('id, email, username, country_code, bio, job_title, mentor_expertise')
      .ilike('email', SEED_EMAIL_PATTERN)
      .eq('has_completed_onboarding', true)
      .eq('is_deleted', false)
      .eq('is_deactivated', false);
    const members: CastMember[] = [];
    const rows: any[] = data ?? [];
    for (let i = 0; i < rows.length; i += 20) {
      const batch = await Promise.all(
        rows.slice(i, i + 20).map(async (p) => {
          const s = await this.spaces.forUser(p.id);
          return {
            id: p.id,
            email: p.email,
            username: p.username,
            country: p.country_code ?? null,
            company: s.company,
            isStudent: s.isStudent,
            spaces: s.spaces,
            bio: p.bio ?? '',
            jobTitle: p.job_title ?? '',
            interests: Array.isArray(p.mentor_expertise) ? p.mentor_expertise : [],
          } as CastMember;
        }),
      );
      members.push(...batch);
    }
    this.cast = { at: Date.now(), members };
    return members;
  }

  // Accounts whose content agents may engage: seeded accounts plus the frozen tester list.
  async engageableAuthors(settings: AgentsSettings): Promise<Set<string>> {
    const cast = await this.loadCast();
    return new Set([...cast.map((m) => m.id), ...settings.tester_user_ids]);
  }

  // Whether a cast member can see content in a space (null: Global / public).
  canSee(member: CastMember, space: string | null): boolean {
    if (!space) return true;
    return member.spaces.some((s) => s.toLowerCase() === space.toLowerCase());
  }

  // Actions each account has already taken today (UTC).
  async actionsToday(): Promise<Map<string, number>> {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const { data } = await this.admin
      .from('agent_actions')
      .select('persona_id')
      .eq('status', 'done')
      .neq('agent', 'onboarding')
      .gte('created_at', since.toISOString())
      .limit(20000);
    const counts = new Map<string, number>();
    for (const r of data ?? []) counts.set(r.persona_id, (counts.get(r.persona_id) ?? 0) + 1);
    return counts;
  }

  // A short, stable description of how this account writes, made once and kept.
  async voiceCard(member: CastMember): Promise<string> {
    const { data } = await this.admin
      .from('agent_personas')
      .select('voice_card')
      .eq('user_id', member.id)
      .maybeSingle();
    if (data?.voice_card) return data.voice_card;
    let card = `${member.username}: ${member.jobTitle || 'member'}${member.isStudent ? ', student' : ''}; writes plainly and warmly.`;
    try {
      const out = await this.llm.json<{ voice: string }>(
        'You create short writing-voice notes for members of an anonymous peer-support community. Reply with JSON {"voice": "..."} only.',
        `Describe in 2 sentences how this member writes (tone, sentence length, what they care about, small quirks). Do not invent a real name.
Username: ${member.username}
Role: ${member.jobTitle || 'not given'}${member.isStudent ? ' (also a student)' : ''}
Company space: ${member.company ?? 'none'}
About: ${member.bio || 'not given'}
Interests: ${member.interests.join(', ') || 'not given'}`,
        { maxTokens: 160, temperature: 0.9 },
      );
      if (out?.voice) card = String(out.voice).slice(0, 600);
    } catch (error) {
      this.logger.warn(`Voice card fell back for ${member.username}: ${String(error)}`);
    }
    await this.admin
      .from('agent_personas')
      .upsert({ user_id: member.id, voice_card: card, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    return card;
  }

  // Open forums by space (hidden, locked and deleted ones left out).
  async forums(): Promise<ForumInfo[]> {
    const { data } = await this.admin
      .from('forums')
      .select('id, name, description, rules, is_global, company_name, is_other_topics')
      .is('deleted_at', null)
      .or('is_hidden.is.null,is_hidden.eq.false')
      .or('is_locked.is.null,is_locked.eq.false');
    return (data ?? []).map((f: any) => ({
      id: f.id,
      name: f.name,
      description: f.description ?? '',
      rules: Array.isArray(f.rules) ? f.rules : [],
      space: f.is_global ? null : f.company_name,
      isOtherTopics: !!f.is_other_topics,
    }));
  }

  async recentTopicTitles(forumId: string, limit = 20): Promise<string[]> {
    const { data } = await this.admin
      .from('forum_topics')
      .select('title')
      .eq('forum_id', forumId)
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: false })
      .limit(limit);
    return (data ?? []).map((t: any) => t.title);
  }

  async recentNookTitles(limit = 25): Promise<string[]> {
    const { data } = await this.admin
      .from('nooks')
      .select('title')
      .order('created_at', { ascending: false })
      .limit(limit);
    return (data ?? []).map((n: any) => n.title);
  }

  async recentPostSnippets(limit = 20): Promise<string[]> {
    const { data } = await this.admin
      .from('feed_posts')
      .select('content')
      .eq('is_archived', false)
      .order('created_at', { ascending: false })
      .limit(limit);
    return (data ?? []).map((p: any) => String(p.content).slice(0, 120));
  }

  // One account's done actions today (UTC), counted the same way as actionsToday.
  async actionsTodayFor(personaId: string): Promise<number> {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const { count } = await this.admin
      .from('agent_actions')
      .select('id', { count: 'exact', head: true })
      .eq('persona_id', personaId)
      .eq('status', 'done')
      .neq('agent', 'onboarding')
      .gte('created_at', since.toISOString());
    return count ?? 0;
  }

  // Done actions per account over the last `days` days, so work spreads across the cast.
  async actionsRecent(days = 7): Promise<Map<string, number>> {
    const { data } = await this.admin
      .from('agent_actions')
      .select('persona_id')
      .eq('status', 'done')
      .neq('agent', 'onboarding')
      .gte('created_at', new Date(Date.now() - days * day).toISOString())
      .limit(50000);
    const counts = new Map<string, number>();
    for (const r of data ?? []) if (r.persona_id) counts.set(r.persona_id, (counts.get(r.persona_id) ?? 0) + 1);
    return counts;
  }

  // Topics started per forum in the last `days` days, and when the latest one went up.
  async forumActivity(days = 7): Promise<Map<string, { recent: number; lastAt: number }>> {
    const { data } = await this.admin
      .from('forum_topics')
      .select('forum_id, created_at')
      .gte('created_at', new Date(Date.now() - days * day).toISOString())
      .or('is_deleted.is.null,is_deleted.eq.false')
      .limit(20000);
    const out = new Map<string, { recent: number; lastAt: number }>();
    for (const t of data ?? []) {
      const cur = out.get(t.forum_id) ?? { recent: 0, lastAt: 0 };
      cur.recent += 1;
      cur.lastAt = Math.max(cur.lastAt, msOf(t.created_at) || 0);
      out.set(t.forum_id, cur);
    }
    return out;
  }

  // Everything started recently anywhere (topics, posts, Nooks), newest first, as
  // "title: opening" lines, so new content does not retell a story already told.
  async recentCreations(days = 14, limit = 150): Promise<string[]> {
    const since = new Date(Date.now() - days * day).toISOString();
    const [topics, posts, nooks] = await Promise.all([
      this.admin.from('forum_topics').select('title, content, created_at').gte('created_at', since).or('is_deleted.is.null,is_deleted.eq.false').order('created_at', { ascending: false }).limit(limit),
      this.admin.from('feed_posts').select('content, created_at').gte('created_at', since).eq('is_archived', false).order('created_at', { ascending: false }).limit(limit),
      this.admin.from('nooks').select('title, description, created_at').gte('created_at', since).order('created_at', { ascending: false }).limit(limit),
    ]);
    const rows = [
      ...(topics.data ?? []).map((t: any) => ({ at: msOf(t.created_at), text: `${t.title}: ${t.content ?? ''}` })),
      ...(posts.data ?? []).map((p: any) => ({ at: msOf(p.created_at), text: String(p.content ?? '') })),
      ...(nooks.data ?? []).map((n: any) => ({ at: msOf(n.created_at), text: `${n.title}: ${n.description ?? ''}` })),
    ];
    return rows
      .sort((a, b) => b.at - a.at)
      .slice(0, limit)
      .map((r) => r.text.replace(/\s+/g, ' ').trim().slice(0, 400));
  }

  // Recent content by engageable authors that can still take comments, newest first.
  async openThreads(authors: Set<string>, days = 3): Promise<{ type: ThreadType; id: string; authorId: string; space: string | null; comments: number; createdAt: number }[]> {
    const since = new Date(Date.now() - days * day).toISOString();
    const ids = [...authors];
    if (!ids.length) return [];
    const [topics, nooks, posts] = await Promise.all([
      this.admin
        .from('forum_topics')
        .select('id, user_id, company_name, comments_count, created_at')
        .in('user_id', ids)
        .gte('created_at', since)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .or('is_hidden.is.null,is_hidden.eq.false')
        .or('is_locked.is.null,is_locked.eq.false')
        .limit(300),
      this.admin
        .from('nooks')
        .select('id, creator_id, scope, company_name, messages_count, created_at')
        .in('creator_id', ids)
        .eq('is_active', true)
        .eq('is_locked', false)
        .gt('expires_at', new Date(Date.now() + 15 * 60 * 1000).toISOString())
        .limit(200),
      this.admin
        .from('feed_posts')
        .select('id, user_id, visibility, company_name, comments_count, created_at')
        .in('user_id', ids)
        .gte('created_at', since)
        .eq('is_archived', false)
        .or('is_hidden.is.null,is_hidden.eq.false')
        .limit(300),
    ]);
    return [
      ...(topics.data ?? []).map((t: any) => ({ type: 'topic' as const, id: t.id, authorId: t.user_id, space: t.company_name ?? null, comments: t.comments_count ?? 0, createdAt: msOf(t.created_at) })),
      ...(nooks.data ?? []).map((n: any) => ({ type: 'nook' as const, id: n.id, authorId: n.creator_id, space: n.scope === 'company' ? n.company_name : null, comments: n.messages_count ?? 0, createdAt: msOf(n.created_at) })),
      ...(posts.data ?? []).map((p: any) => ({ type: 'post' as const, id: p.id, authorId: p.user_id, space: p.visibility === 'company' ? p.company_name : null, comments: p.comments_count ?? 0, createdAt: msOf(p.created_at) })),
    ];
  }

  // The main message and the conversation so far.
  async thread(type: ThreadType, id: string): Promise<Thread | null> {
    if (type === 'topic') {
      const { data: t } = await this.admin
        .from('forum_topics')
        .select('id, user_id, title, content, company_name, created_at, forum_id, forum:forum_id(name)')
        .eq('id', id)
        .maybeSingle();
      if (!t) return null;
      const { data: c } = await this.admin
        .from('forum_comments')
        .select('id, user_id, content, parent_comment_id, created_at, user_profile:user_id(username)')
        .eq('topic_id', id)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: true })
        .limit(40);
      return {
        type, id, authorId: t.user_id, title: t.title, content: t.content, createdAt: msOf(t.created_at),
        space: t.company_name ?? null,
        forumId: t.forum_id ?? undefined,
        where: `forum "${t.forum?.name ?? 'forum'}"${t.company_name ? ` in the ${t.company_name} space` : ' (Global)'}`,
        comments: (c ?? []).map((x: any) => ({ id: x.id, userId: x.user_id, username: x.user_profile?.username ?? 'member', content: x.content, parentId: x.parent_comment_id, createdAt: msOf(x.created_at) })),
      };
    }
    if (type === 'nook') {
      const { data: n } = await this.admin
        .from('nooks')
        .select('id, creator_id, title, description, scope, company_name, created_at')
        .eq('id', id)
        .maybeSingle();
      if (!n) return null;
      const { data: m } = await this.admin
        .from('nook_messages')
        .select('id, user_id, content, parent_message_id, created_at, user:user_id(username)')
        .eq('nook_id', id)
        .or('is_deleted.is.null,is_deleted.eq.false')
        .order('created_at', { ascending: true })
        .limit(40);
      const space = n.scope === 'company' ? n.company_name : null;
      return {
        type, id, authorId: n.creator_id, title: n.title, content: n.description, createdAt: msOf(n.created_at),
        space,
        where: `a 24-hour Nook${space ? ` in the ${space} space` : ''}`,
        comments: (m ?? []).map((x: any) => ({ id: x.id, userId: x.user_id, username: x.user?.username ?? 'member', content: x.content, parentId: x.parent_message_id, createdAt: msOf(x.created_at) })),
      };
    }
    const { data: p } = await this.admin
      .from('feed_posts')
      .select('id, user_id, content, visibility, company_name, created_at')
      .eq('id', id)
      .maybeSingle();
    if (!p) return null;
    const { data: c } = await this.admin
      .from('feed_comments')
      .select('id, user_id, content, parent_comment_id, created_at, user:user_id(username)')
      .eq('content_type', 'post')
      .eq('content_id', id)
      .or('is_deleted.is.null,is_deleted.eq.false')
      .order('created_at', { ascending: true })
      .limit(40);
    const space = p.visibility === 'company' ? p.company_name : null;
    return {
      type, id, authorId: p.user_id, title: '', content: p.content, createdAt: msOf(p.created_at),
      space,
      where: `a feed post${space ? ` for the ${space} space` : ''}`,
      comments: (c ?? []).map((x: any) => ({ id: x.id, userId: x.user_id, username: x.user?.username ?? 'member', content: x.content, parentId: x.parent_comment_id, createdAt: msOf(x.created_at) })),
    };
  }

  // Recent items by engageable authors that can take a reaction.
  async engageTargets(authors: Set<string>, limit = 200) {
    const since = new Date(Date.now() - 3 * day).toISOString();
    const ids = [...authors];
    if (!ids.length) return [];
    const [topics, posts, nooks, messages, comments] = await Promise.all([
      this.admin.from('forum_topics').select('id, user_id, title, content, company_name').in('user_id', ids).gte('created_at', since).or('is_deleted.is.null,is_deleted.eq.false').limit(limit),
      this.admin.from('feed_posts').select('id, user_id, content, visibility, company_name').in('user_id', ids).gte('created_at', since).eq('is_archived', false).limit(limit),
      this.admin.from('nooks').select('id, creator_id, title, description, scope, company_name').in('creator_id', ids).eq('is_active', true).gt('expires_at', new Date().toISOString()).limit(limit),
      this.admin.from('nook_messages').select('id, user_id, content, nook:nook_id(scope, company_name, is_active, expires_at)').in('user_id', ids).gte('created_at', since).limit(limit),
      this.admin.from('forum_comments').select('id, user_id, content, topic:topic_id(company_name)').in('user_id', ids).gte('created_at', since).limit(limit),
    ]);
    type Target = { kind: 'topic' | 'post' | 'nook' | 'nook_message' | 'topic_comment'; id: string; authorId: string; text: string; space: string | null };
    const out: Target[] = [
      ...(topics.data ?? []).map((t: any) => ({ kind: 'topic' as const, id: t.id, authorId: t.user_id, text: `${t.title}: ${t.content}`, space: t.company_name ?? null })),
      ...(posts.data ?? []).map((p: any) => ({ kind: 'post' as const, id: p.id, authorId: p.user_id, text: p.content, space: p.visibility === 'company' ? p.company_name : null })),
      ...(nooks.data ?? []).map((n: any) => ({ kind: 'nook' as const, id: n.id, authorId: n.creator_id, text: `${n.title}: ${n.description}`, space: n.scope === 'company' ? n.company_name : null })),
      ...(messages.data ?? [])
        .filter((m: any) => m.nook?.is_active && new Date(m.nook.expires_at) > new Date())
        .map((m: any) => ({ kind: 'nook_message' as const, id: m.id, authorId: m.user_id, text: m.content, space: m.nook?.scope === 'company' ? m.nook.company_name : null })),
      ...(comments.data ?? []).map((c: any) => ({ kind: 'topic_comment' as const, id: c.id, authorId: c.user_id, text: c.content, space: c.topic?.company_name ?? null })),
    ];
    return out.map((t) => ({ ...t, text: String(t.text ?? '').slice(0, 400) }));
  }

  // Targets this account has already engaged in a given way, so toggles aren't undone.
  async alreadyDone(personaId: string, targetIds: string[]): Promise<Set<string>> {
    if (!targetIds.length) return new Set();
    const { data } = await this.admin
      .from('agent_actions')
      .select('target_id, action')
      .eq('persona_id', personaId)
      .in('target_id', targetIds)
      .eq('status', 'done');
    return new Set((data ?? []).map((r: any) => `${r.target_id}:${r.action}`));
  }

  // Forums each account has joined.
  async memberships(userIds: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    for (let i = 0; i < userIds.length; i += 200) {
      const { data } = await this.admin
        .from('forum_members')
        .select('user_id, forum_id')
        .in('user_id', userIds.slice(i, i + 200))
        .limit(20000);
      for (const r of data ?? []) {
        if (!out.has(r.user_id)) out.set(r.user_id, new Set());
        out.get(r.user_id)!.add(r.forum_id);
      }
    }
    return out;
  }

  async isForumMember(userId: string, forumId: string): Promise<boolean> {
    const { data } = await this.admin
      .from('forum_members')
      .select('id')
      .eq('user_id', userId)
      .eq('forum_id', forumId)
      .maybeSingle();
    return !!data;
  }

  // Drop the cached cast, so a newly onboarded account can act straight away.
  forgetCast(): void {
    this.cast = null;
  }

  isStudentsSpace(space: string | null): boolean {
    return !!space && space.toLowerCase() === STUDENTS_SPACE.toLowerCase();
  }
}
