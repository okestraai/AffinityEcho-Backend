import { Injectable, NotFoundException } from '@nestjs/common';
import { getPool } from '../../database/pg-client';
import { SpacesService } from '../spaces/spaces.service';
import { trackServerEvent } from '../analytics/server-events';

// A shared post, topic or Nook as anyone with the link sees it, signed in or not. Only Global
// content is shown; company and Students content stays with its members. Built field by field:
// no user ids, real or encrypted names, emails or companies ever leave here.
export const PUBLIC_KINDS = ['post', 'topic', 'nook'] as const;
export type PublicKind = (typeof PUBLIC_KINDS)[number];

export interface PublicAuthor {
  handle: string;
  avatar: string | null;
}

export interface PublicReply {
  id: string;
  parentId: string | null;
  content: string;
  createdAt: string;
  author: PublicAuthor;
}

export interface PublicItem {
  kind: PublicKind;
  id: string;
  title: string | null;
  content: string;
  tags: string[];
  createdAt: string;
  author: PublicAuthor;
  // Where it was posted (the forum's name for a topic).
  place: string | null;
  // Nooks: when the room closes.
  expiresAt: string | null;
  counts: Record<string, number>;
  replies: PublicReply[];
}

export type PublicResult = { status: 'ok'; item: PublicItem } | { status: 'members_only'; kind: PublicKind };

const MAX_REPLIES = 50;
const ANONYMOUS: PublicAuthor = { handle: 'Anonymous', avatar: null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Avatars are emoji. Anything that looks like a link is dropped, so a member can't plant a tracking
// image that loads for every visitor who opens the link.
export const safeAvatar = (avatar: string | null | undefined): string | null =>
  avatar && avatar.length <= 16 && !/[/:\\.]/.test(avatar) ? avatar : null;

// Members appear by their in-app handle and avatar; anonymous content stays anonymous.
export function authorOf(row: { is_anonymous?: boolean | null; username?: string | null; avatar?: string | null }): PublicAuthor {
  if (row.is_anonymous || !row.username) return { ...ANONYMOUS };
  return { handle: row.username, avatar: safeAvatar(row.avatar) };
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));
const n = (v: unknown) => Number(v ?? 0) || 0;

@Injectable()
export class PublicContentService {
  constructor(private readonly spaces: SpacesService) {}

  // track: a person opening the link (link-preview bots aren't counted).
  async view(kind: PublicKind, id: string, track = true): Promise<PublicResult> {
    if (!PUBLIC_KINDS.includes(kind) || !UUID.test(id)) throw new NotFoundException('Not found');
    const result = kind === 'post' ? await this.post(id) : kind === 'topic' ? await this.topic(id) : await this.nook(id);
    if (track && result.status === 'ok') trackServerEvent('shared_view', null, { kind, id });
    return result;
  }

  private gone(): never {
    throw new NotFoundException('This is no longer available');
  }

  private async post(id: string): Promise<PublicResult> {
    const { rows } = await getPool().query(
      `SELECT p.*, u.username, u.avatar
         FROM feed_posts p LEFT JOIN user_profiles u ON u.id = p.user_id
        WHERE p.id = $1`,
      [id],
    );
    const p = rows[0];
    if (!p || p.is_hidden || p.is_archived || p.is_deleted) this.gone();
    // Only Global posts are public; company and connections-only posts stay with members.
    if ((p.visibility ?? 'global') !== 'global' || p.company_name) return { status: 'members_only', kind: 'post' };
    await this.spaces.assertFenced(null, 'feed_posts', p, 'Post');
    const replies = await this.replies(
      `SELECT c.id, c.parent_comment_id AS parent_id, c.content, c.created_at, c.is_anonymous, u.username, u.avatar
         FROM feed_comments c LEFT JOIN user_profiles u ON u.id = c.user_id
        WHERE c.content_type = 'post' AND c.content_id = $1
          AND coalesce(c.is_deleted, false) = false AND coalesce(c.is_hidden, false) = false
        ORDER BY c.created_at ASC LIMIT ${MAX_REPLIES}`,
      id,
    );
    return {
      status: 'ok',
      item: {
        kind: 'post', id: p.id, title: null, content: p.content, tags: p.tags ?? [], createdAt: iso(p.created_at),
        author: authorOf(p), place: null, expiresAt: null,
        counts: { likes: n(p.likes_count), comments: n(p.comments_count) },
        replies,
      },
    };
  }

  private async topic(id: string): Promise<PublicResult> {
    const { rows } = await getPool().query(
      `SELECT t.*, u.username, u.avatar,
              f.name AS forum_name, f.company_name AS forum_company, f.is_hidden AS forum_hidden,
              f.deleted_at AS forum_deleted_at, f.allowed_countries AS forum_countries, f.is_global AS forum_global
         FROM forum_topics t
         LEFT JOIN user_profiles u ON u.id = t.user_id
         LEFT JOIN forums f ON f.id = t.forum_id
        WHERE t.id = $1`,
      [id],
    );
    const t = rows[0];
    if (!t || t.is_hidden || t.is_deleted || t.forum_hidden || t.forum_deleted_at) this.gone();
    // Space forums, and forums limited to some countries, are for members.
    // Only topics in an open Global forum are public: anything tied to a space or a country list stays with members.
    if (t.forum_global !== true || t.company_name || t.forum_company || (t.forum_countries ?? []).length || (t.scope ?? 'global') !== 'global')
      return { status: 'members_only', kind: 'topic' };
    await this.spaces.assertFenced(null, 'global_forums', t, 'Topic');
    const replies = await this.replies(
      `SELECT c.id, c.parent_comment_id AS parent_id, c.content, c.created_at, c.is_anonymous, u.username, u.avatar
         FROM forum_comments c LEFT JOIN user_profiles u ON u.id = c.user_id
        WHERE c.topic_id = $1
          AND coalesce(c.is_deleted, false) = false AND coalesce(c.is_hidden, false) = false AND coalesce(c.is_removed, false) = false
        ORDER BY c.created_at ASC LIMIT ${MAX_REPLIES}`,
      id,
    );
    return {
      status: 'ok',
      item: {
        kind: 'topic', id: t.id, title: t.title, content: t.content, tags: t.tags ?? [], createdAt: iso(t.created_at),
        author: authorOf(t), place: t.forum_name ?? null, expiresAt: null,
        counts: {
          heard: n(t.reaction_heard_count), validated: n(t.reaction_validated_count),
          inspired: n(t.reaction_inspired_count), comments: n(t.comments_count),
        },
        replies,
      },
    };
  }

  private async nook(id: string): Promise<PublicResult> {
    const { rows } = await getPool().query(
      `SELECT n.*, u.username, u.avatar
         FROM nooks n LEFT JOIN user_profiles u ON u.id = n.creator_id
        WHERE n.id = $1`,
      [id],
    );
    const k = rows[0];
    const closed = !k || !k.is_active || k.is_locked || k.is_hidden || k.deleted_at || new Date(k.expires_at).getTime() <= Date.now();
    if (closed) this.gone();
    if ((k.scope ?? 'global') !== 'global' || k.company_name) return { status: 'members_only', kind: 'nook' };
    await this.spaces.assertFenced(null, 'nooks', k, 'Nook');
    const replies = await this.replies(
      `SELECT m.id, m.parent_message_id AS parent_id, m.content, m.created_at, m.is_anonymous, u.username, u.avatar
         FROM nook_messages m LEFT JOIN user_profiles u ON u.id = m.user_id
        WHERE m.nook_id = $1
          AND coalesce(m.is_deleted, false) = false AND coalesce(m.is_hidden, false) = false AND coalesce(m.is_removed, false) = false
        ORDER BY m.created_at ASC LIMIT ${MAX_REPLIES}`,
      id,
    );
    return {
      status: 'ok',
      item: {
        // Nook creators are always anonymous in the room.
        kind: 'nook', id: k.id, title: k.title, content: k.description, tags: k.hashtags ?? [], createdAt: iso(k.created_at),
        author: { ...ANONYMOUS }, place: null, expiresAt: iso(k.expires_at),
        counts: { members: n(k.members_count), messages: n(k.messages_count) },
        replies,
      },
    };
  }

  private async replies(sql: string, id: string): Promise<PublicReply[]> {
    const { rows } = await getPool().query(sql, [id]);
    // Oldest first, so a parent comes before its replies. A reply to a removed message goes with it.
    const shown = new Set<string>();
    const kept = rows.filter((r: any) => {
      if (r.parent_id && !shown.has(r.parent_id)) return false;
      shown.add(r.id);
      return true;
    });
    return kept.map((r: any) => ({
      id: r.id,
      parentId: r.parent_id ?? null,
      content: r.content,
      createdAt: iso(r.created_at),
      author: authorOf(r),
    }));
  }

  // ── Link previews (WhatsApp, LinkedIn, iMessage, Slack) ─────────
  async previewHtml(kind: PublicKind, id: string, appOrigin: string): Promise<string> {
    const paths: Record<PublicKind, string> = { post: 'feeds', topic: 'forums', nook: 'nooks' };
    const url = `${appOrigin}/${paths[kind] ?? 'feeds'}/${UUID.test(id) ? id : ''}`;
    let title = 'Shared on Affinity Echo';
    let description = 'An anonymous community for honest conversations. Join to read and reply.';
    try {
      const result = await this.view(kind, id, false);
      if (result.status === 'ok') {
        const it = result.item;
        const text = it.content.replace(/\s+/g, ' ').trim();
        title = it.title ? clipText(it.title, 90) : clipText(text, 70) || title;
        description = clipText(text, 160) || description;
      }
    } catch {
      // Gone or not found: the generic card.
    }
    return previewPage({ title, description, url });
  }
}

export function clipText(text: string, max: number): string {
  const t = String(text ?? '').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const IMAGE = 'https://affinityecho.com/affinity-echo-logo-hd.png';

export function previewPage({ title, description, url }: { title: string; description: string; url: string }): string {
  const t = escapeHtml(title);
  const d = escapeHtml(description);
  const u = escapeHtml(url);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="robots" content="noindex, nofollow">
<title>${t} · Affinity Echo</title>
<meta name="description" content="${d}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Affinity Echo">
<meta property="og:title" content="${t}">
<meta property="og:description" content="${d}">
<meta property="og:url" content="${u}">
<meta property="og:image" content="${IMAGE}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${t}">
<meta name="twitter:description" content="${d}">
<meta name="twitter:image" content="${IMAGE}">
<link rel="canonical" href="${u}">
</head><body><p><a href="${u}">${t}</a></p><p>${d}</p></body></html>`;
}
