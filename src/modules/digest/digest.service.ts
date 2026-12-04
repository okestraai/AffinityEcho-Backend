import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getPool } from '../../database/pg-client';
import { EmailService } from '../../common/utils/email/email.service';
import { FeedsService } from '../feeds/services/feeds.service';
import { SpacesService } from '../spaces/spaces.service';
import {
  ContentTypeFilter,
  FeedSortBy,
} from '../feeds/dto/query-feed.dto';
import { isAgentAccount } from '../../common/utils/agent-account';
import logger from '../../common/utils/logger.util';
import { digestUnsubscribeToken } from './digest-token';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import { AgentsCopywriterService, DigestCopy } from '../agents/agents-copywriter.service';

export type DigestPeriod = 'daily' | 'weekly';

export interface DigestRecipient {
  id: string;
  email: string;
  username: string | null;
  digest_frequency?: string | null;
  first_name_encrypted?: string | null;
}

export interface DigestItem {
  kind: 'topic' | 'post' | 'nook';
  id: string;
  authorId: string;
  title: string | null;
  snippet: string;
  where: string | null;
  author: string;
  comments: number;
  reactions: number;
  closesIn?: string;
  url: string;
}

export interface DigestContent {
  topics: DigestItem[];
  posts: DigestItem[];
  nooks: DigestItem[];
  activity: { id: string; title: string; message: string }[];
}

export type DigestOutcome = 'sent' | 'skipped' | 'already_sent' | 'failed';

// What each digest holds at most, and how fresh things must be.
export const DIGEST_LIMITS = { topics: 3, posts: 3, nooks: 2, activity: 5 };
// The same store pages the web app's Get-the-app badges open.
export const STORE_LINKS = {
  ios: 'https://apps.apple.com/app/id6762884859',
  android: 'https://play.google.com/store/apps/details?id=com.okestra.affinityecho',
};
const NOOK_MIN_OPEN_MS = 3 * 60 * 60 * 1000;
const REPEAT_WINDOW_DAYS = 7;
const MIN_ITEMS = 2;
const JOINED_FORUM_BOOST = 1.5;
const OWN_SPACE_BOOST = 1.3;

const clip = (text: unknown, max: number): string => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const hoursLeft = (expiresAt: string, now: number): string => {
  const h = Math.floor((new Date(expiresAt).getTime() - now) / 3600000);
  return h >= 1 ? `${h}h` : 'under an hour';
};

@Injectable()
export class DigestService {
  constructor(
    private readonly config: ConfigService,
    private readonly feeds: FeedsService,
    private readonly spaces: SpacesService,
    private readonly email: EmailService,
    private readonly encryption: EncryptionUtil,
    private readonly copywriter: AgentsCopywriterService,
  ) {}

  private get appUrl(): string {
    return (this.config.get<string>('FRONTEND_URL') || 'https://app.affinityecho.com').replace(/\/$/, '');
  }

  private get apiUrl(): string {
    return (this.config.get<string>('BACKEND_URL') || 'https://api.affinityecho.com').replace(/\/$/, '');
  }

  link(path: string, period: DigestPeriod): string {
    return `${this.appUrl}${path}?utm_source=digest&utm_medium=email&utm_campaign=${period}`;
  }

  unsubscribeUrl(userId: string): string {
    const token = digestUnsubscribeToken(userId, this.config.get<string>('JWT_SECRET') || '');
    return `${this.apiUrl}/api/v1/email/unsubscribe?token=${encodeURIComponent(token)}`;
  }

  /** Real members who should get a digest today. AI-operated accounts never do. */
  async recipients(): Promise<DigestRecipient[]> {
    const { rows } = await getPool().query(
      `SELECT id, email, username, digest_frequency, first_name_encrypted
         FROM user_profiles
        WHERE email_notifications = true
          AND COALESCE(digest_frequency, 'daily') <> 'never'
          AND COALESCE(is_deleted, false) = false
          AND COALESCE(is_deactivated, false) = false
          AND COALESCE(is_suspended, false) = false
          AND has_completed_onboarding = true
          AND email IS NOT NULL
          AND email NOT ILIKE '%+seed%'`,
    );
    return (rows as DigestRecipient[]).filter((u) => !isAgentAccount(u.email));
  }

  private async feedItems(userId: string, contentType: ContentTypeFilter, limit: number) {
    try {
      const res: any = await this.feeds.getAggregatedFeed(userId, {
        contentType,
        sortBy: FeedSortBy.ENGAGEMENT,
        limit,
        page: 1,
      } as any);
      return (res?.data ?? []) as any[];
    } catch (err) {
      logger.warn('Digest: feed lookup failed', {
        module: 'Digest',
        userId,
        contentType,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  private async recentlySent(userId: string): Promise<Set<string>> {
    const { rows } = await getPool().query(
      `SELECT item_ids FROM email_digests
        WHERE user_id = $1 AND status = 'sent'
          AND digest_date >= (CURRENT_DATE - $2::int)`,
      [userId, REPEAT_WINDOW_DAYS],
    );
    return new Set(rows.flatMap((r: any) => (Array.isArray(r.item_ids) ? r.item_ids : [])));
  }

  private async joinedForums(userId: string): Promise<Set<string>> {
    const { rows } = await getPool().query(
      'SELECT forum_id FROM forum_members WHERE user_id = $1',
      [userId],
    );
    return new Set(rows.map((r: any) => r.forum_id));
  }

  private async unreadActivity(userId: string, since: Date) {
    const { rows } = await getPool().query(
      `SELECT id, title, message FROM notifications
        WHERE user_id = $1 AND COALESCE(is_delivered, false) = false AND created_at >= $2
        ORDER BY created_at DESC LIMIT $3`,
      [userId, since.toISOString(), DIGEST_LIMITS.activity],
    );
    return rows as { id: string; title: string; message: string }[];
  }

  /** Builds one member's digest from the same feed they see in the app. */
  async build(user: DigestRecipient, period: DigestPeriod, now = Date.now()): Promise<DigestContent> {
    // New means newer than both the window and the member's last digest, so nothing is told twice.
    const window = now - (period === 'weekly' ? 7 : 1) * 86400000;
    const last = await this.lastSentAt(user.id);
    const since = new Date(Math.max(window, last ?? 0));
    const [topicRows, postRows, nookRows, sent, joined, viewer, activity] = await Promise.all([
      this.feedItems(user.id, ContentTypeFilter.TOPIC, 30),
      this.feedItems(user.id, ContentTypeFilter.POST, 30),
      this.feedItems(user.id, ContentTypeFilter.NOOK, 15),
      this.recentlySent(user.id),
      this.joinedForums(user.id),
      this.spaces.forUser(user.id).catch(() => null),
      this.unreadActivity(user.id, since),
    ]);
    const ownSpaces = new Set((viewer?.spaces ?? []).map((s: string) => s.toLowerCase()));

    const fresh = (row: any) => new Date(row.created_at).getTime() >= since.getTime();
    const author = (row: any) =>
      row.is_anonymous ? 'Anonymous' : row.author?.display_name || row.author?.username || 'A member';

    // Feed order is the ranking; joined forums and the member's own space lift an item.
    const rank = (rows: any[], boost: (row: any) => number) =>
      rows
        .map((row, i) => ({ row, score: (1 / (1 + i)) * boost(row) }))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.row);

    const topics: DigestItem[] = rank(topicRows.filter(fresh), (r) =>
      (joined.has(r.content?.forum_id) ? JOINED_FORUM_BOOST : 1) *
      (r.content?.space && ownSpaces.has(String(r.content.space).toLowerCase()) ? OWN_SPACE_BOOST : 1),
    ).map((r) => ({
      kind: 'topic',
      id: r.content_id,
      authorId: r.user_id,
      title: clip(r.content?.title, 90),
      snippet: clip(r.content?.text, 140),
      where: r.content?.forum_name ?? null,
      author: author(r),
      comments: r.engagement?.comments ?? 0,
      reactions: r.engagement?.likes ?? 0,
      url: this.link(`/dashboard/forums/topic/${r.content_id}`, period),
    }));

    const posts: DigestItem[] = postRows.filter(fresh).map((r) => ({
      kind: 'post',
      id: r.content_id,
      authorId: r.user_id,
      title: null,
      snippet: clip(r.content?.text, 200),
      where: null,
      author: author(r),
      comments: r.engagement?.comments ?? 0,
      reactions: r.engagement?.likes ?? 0,
      url: this.link(`/dashboard/feeds/post/${r.content_id}`, period),
    }));

    // A Nook must still be open well after the email lands.
    const nooks: DigestItem[] = nookRows
      .filter((r) => r.content?.expires_at && new Date(r.content.expires_at).getTime() - now >= NOOK_MIN_OPEN_MS)
      .map((r) => ({
        kind: 'nook',
        id: r.content_id,
        authorId: r.user_id,
        title: clip(r.content?.title, 90),
        snippet: clip(r.content?.text, 140),
        where: null,
        author: author(r),
        comments: r.engagement?.comments ?? 0,
        reactions: r.content?.nook_members ?? 0,
        closesIn: hoursLeft(r.content.expires_at, now),
        url: this.link(`/dashboard/nooks/${r.content_id}`, period),
      }));

    // One item per author across the whole email, and nothing sent in the last week.
    const authors = new Set<string>();
    const take = (items: DigestItem[], max: number) => {
      const out: DigestItem[] = [];
      for (const item of items) {
        if (out.length >= max) break;
        if (sent.has(item.id) || authors.has(item.authorId)) continue;
        if (!item.snippet && !item.title) continue;
        authors.add(item.authorId);
        out.push(item);
      }
      return out;
    };

    return {
      topics: take(topics, DIGEST_LIMITS.topics),
      posts: take(posts, DIGEST_LIMITS.posts),
      nooks: take(nooks, DIGEST_LIMITS.nooks),
      activity,
    };
  }

  /** What the email calls the member: their first name, or their username if none is stored. */
  nameFor(user: DigestRecipient): string {
    if (user.first_name_encrypted) {
      try {
        const first = this.encryption.decrypt(user.first_name_encrypted).trim().split(/\s+/)[0];
        if (/^\p{L}[\p{L}'-]{1,19}$/u.test(first))
          return first.charAt(0).toUpperCase() + first.slice(1);
      } catch {
        // fall back to the username
      }
    }
    return user.username || 'there';
  }

  /**
   * A personal subject that opens with the member's name and leads with their top item.
   * The wording rotates per member and day so the same line doesn't land every morning.
   */
  subject(content: DigestContent, period: DigestPeriod, name: string, seed = ''): string {
    const lead = content.topics[0] ?? content.posts[0] ?? content.nooks[0];
    const pick = (options: string[]) => {
      let h = 0;
      for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      return options[h % options.length];
    };
    const fit = (build: (headline: string) => string, text: string) => {
      // Keep the whole subject short enough to show in full on a phone.
      for (let max = 60; max >= 20; max -= 10) {
        const line = build(clip(text, max));
        if (line.length <= 78) return line;
      }
      return build(clip(text, 20));
    };

    const replies = content.activity.length;
    if (replies > 0 && !lead)
      return `${name}, you have ${replies} new update${replies === 1 ? '' : 's'} waiting`;
    if (!lead)
      return period === 'weekly' ? `${name}, here's your week on AffinityEcho` : `${name}, here's what you missed today`;

    const text = lead.title || lead.snippet;
    if (replies > 0)
      return fit((h) => `${name}, people replied to you, plus "${h}"`, text);
    if (period === 'weekly')
      return fit((h) => pick([
        `${name}, the conversation of the week: "${h}"`,
        `${name}, you missed this one this week: "${h}"`,
      ]), text);
    if (lead.kind === 'nook')
      return fit((h) => `${name}, "${h}" is open for ${lead.closesIn}. Come talk`, text);
    if (lead.kind === 'post')
      return fit((h) => pick([
        `${name}, this post has people talking: "${h}"`,
        `${name}, would you agree? "${h}"`,
      ]), text);
    return fit((h) => pick(lead.comments >= 3
      ? [
          `${name}, everyone's weighing in on "${h}"`,
          `${name}, ${lead.comments} people have thoughts on "${h}"`,
          `${name}, what would you say? "${h}"`,
        ]
      : [
          `${name}, you'll want to see this: "${h}"`,
          `${name}, what would you say? "${h}"`,
          `${name}, someone asked: "${h}"`,
        ]), text);
  }

  private async claim(userId: string, day: string): Promise<boolean> {
    const { rows } = await getPool().query(
      `INSERT INTO email_digests (user_id, digest_date) VALUES ($1, $2)
       ON CONFLICT (user_id, digest_date) DO NOTHING RETURNING id`,
      [userId, day],
    );
    return rows.length > 0;
  }

  // Every parameter is cast: $3 is read both as the varchar column and against a text literal, and
  // without the cast Postgres refuses the query ("inconsistent types deduced for parameter $3").
  private async finish(
    userId: string,
    day: string,
    status: DigestOutcome,
    itemIds: string[] = [],
    error?: string,
    copy?: DigestCopy,
  ) {
    await getPool().query(
      `UPDATE email_digests SET status = $3::varchar, item_ids = $4::jsonb, error = $5::text,
              subject = $6::text, angle = $7::text, copy_source = $8::text,
              sent_at = CASE WHEN $3::varchar = 'sent' THEN now() ELSE sent_at END
        WHERE user_id = $1::uuid AND digest_date = $2::date`,
      [userId, day, status, JSON.stringify(itemIds), error ?? null, copy?.subject ?? null, copy?.angle ?? null, copy?.source ?? null],
    );
  }

  /** When this member's last digest went out; only content after it counts as new. */
  private async lastSentAt(userId: string): Promise<number | null> {
    const { rows } = await getPool().query(
      `SELECT max(sent_at) AS at FROM email_digests WHERE user_id = $1 AND status = 'sent'`,
      [userId],
    );
    return rows[0]?.at ? new Date(rows[0].at).getTime() : null;
  }

  private async recentSubjects(userId: string): Promise<string[]> {
    const { rows } = await getPool().query(
      `SELECT subject FROM email_digests WHERE user_id = $1 AND subject IS NOT NULL
        ORDER BY digest_date DESC LIMIT 5`,
      [userId],
    );
    return rows.map((r: any) => r.subject);
  }

  /**
   * The Copywriter agent writes the subject, preview and opening line; the template subject is the
   * fallback. The item the subject is about moves to the top of its section.
   */
  private async copyFor(user: DigestRecipient, content: DigestContent, period: DigestPeriod, name: string, now: number) {
    const seed = `${user.id}:${new Date(now).toISOString().slice(0, 10)}`;
    const fallback = this.subject(content, period, name, seed);
    const items = [...content.topics, ...content.posts, ...content.nooks];
    const copy = await this.copywriter.write({
      userId: user.id,
      name,
      period,
      items: items.map((it) => ({
        kind: it.kind,
        text: it.title || it.snippet,
        forum: it.where,
        replies: it.comments,
        closesIn: it.closesIn,
      })),
      newReplies: content.activity.length,
      recentSubjects: await this.recentSubjects(user.id),
      fallback,
      seed,
    });
    const lead = copy.lead != null ? items[copy.lead] : undefined;
    if (lead) {
      const section = lead.kind === 'topic' ? content.topics : lead.kind === 'post' ? content.posts : content.nooks;
      section.splice(section.indexOf(lead), 1);
      section.unshift(lead);
    }
    return copy;
  }

  /** Emails a built digest and returns the copy it went out with. */
  private async deliver(user: DigestRecipient, content: DigestContent, period: DigestPeriod, now = Date.now()) {
    const name = this.nameFor(user);
    const copy = await this.copyFor(user, content, period, name, now);
    await this.email.sendDigestEmail(user.email, copy.subject, {
      username: name,
      period,
      preheader: copy.preheader,
      ...content,
      appUrl: this.link('/dashboard', period),
      notificationsUrl: this.link('/dashboard/notifications', period),
      appStoreUrl: STORE_LINKS.ios,
      playStoreUrl: STORE_LINKS.android,
      badgeBaseUrl: this.appUrl,
      settingsUrl: this.link('/dashboard/profile', period).replace('?', '?tab=settings&'),
      unsubscribeUrl: this.unsubscribeUrl(user.id),
    });
    return copy;
  }

  /** Emails an admin the digest they would get today, without claiming or recording it. */
  async preview(user: DigestRecipient, period: DigestPeriod, now = Date.now()) {
    const content = await this.build(user, period, now);
    const copy = await this.deliver(user, content, period, now);
    return {
      subject: copy.subject,
      angle: copy.angle,
      source: copy.source,
      items: content.topics.length + content.posts.length + content.nooks.length,
    };
  }

  /**
   * Builds and emails one member's digest, claimed per day so a member never gets two.
   */
  async send(
    user: DigestRecipient,
    period: DigestPeriod,
    opts: { now?: number } = {},
  ): Promise<DigestOutcome> {
    if (isAgentAccount(user.email)) return 'skipped';
    const now = opts.now ?? Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    if (!(await this.claim(user.id, day))) return 'already_sent';

    try {
      const content = await this.build(user, period, now);
      const items = [...content.topics, ...content.posts, ...content.nooks];
      if (items.length < MIN_ITEMS && content.activity.length === 0) {
        await this.finish(user.id, day, 'skipped');
        return 'skipped';
      }

      const copy = await this.deliver(user, content, period, now);

      await this.finish(user.id, day, 'sent', items.map((i) => i.id), undefined, copy);
      if (content.activity.length) {
        await getPool().query(
          `UPDATE notifications SET is_delivered = true, delivered_at = now() WHERE id = ANY($1::uuid[])`,
          [content.activity.map((a) => a.id)],
        );
      }
      return 'sent';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Digest send failed', { module: 'Digest', userId: user.id, error: message });
      await this.finish(user.id, day, 'failed', [], message).catch(() => undefined);
      return 'failed';
    }
  }

  /** Turns digests off for a member (from an unsubscribe link). */
  async unsubscribe(userId: string): Promise<boolean> {
    const { rowCount } = await getPool().query(
      `UPDATE user_profiles SET digest_frequency = 'never', updated_at = now() WHERE id = $1`,
      [userId],
    );
    return (rowCount ?? 0) > 0;
  }
}
