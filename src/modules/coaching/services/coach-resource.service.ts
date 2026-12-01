/**
 * CoachResourceService — grounds the coach in REAL Affinity Echo resources the
 * user can actually access, so recommendations are true (not hallucinated).
 *
 * Given the user + the current theme it searches, read-only:
 *   • active mentors whose expertise/industries match (recommend by handle),
 *   • forum topics — prioritising the forums the user already belongs to, then
 *     platform-wide global forums (recommend by title + forum),
 *   • recent public feed posts across the platform.
 *
 * Postgres full-text search (websearch_to_tsquery) over existing tables. The
 * coach may recommend ONLY what this returns; the stance forbids inventing more.
 */
import { Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { getPool } from '../../../database/pg-client';
import { CoachResourceLinks } from '../interfaces/coaching.types';
// Plain helpers only (no feature module import): the admin's content geofence limits what the
// coach may recommend the same way it limits what the member sees.
import { STAFF_ROLES } from '../../spaces/spaces.constants';
import { geofenceSettings } from '../../geo/geofence-settings';
import { viewerGeo } from '../../geo/geo-match';
import {
  Fence,
  MEMBER_ORIGIN,
  contentFence,
  fenceAllows,
} from '../../geo/geo-content';

export interface CoachResources {
  mentors: { handle: string; expertise: string; bio: string; userId: string }[];
  topics: { title: string; forum: string; topicId: string }[];
  posts: { snippet: string; postId: string }[];
}

const EMPTY: CoachResources = { mentors: [], topics: [], posts: [] };

// Generic words that shouldn't drive matching (kept small — ts_rank sorts the rest).
const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'have', 'has', 'had', 'want',
  'wants', 'need', 'needs', 'help', 'would', 'could', 'should', 'about', 'from',
  'your', 'you', 'are', 'was', 'were', 'into', 'some', 'they', 'them', 'their',
  'what', 'when', 'where', 'which', 'will', 'been', 'being', 'just', 'like',
  'really', 'feel', 'think', 'know', 'get', 'got', 'one', 'more', 'most', 'also',
  'than', 'then', 'out', 'can', 'any', 'how', 'who', 'why', 'but', 'not', 'all',
  'looking', 'find', 'someone', 'anyone', 'people', 'person',
  'work', 'working', 'today', 'better', 'good', 'bad', 'way', 'ways', 'thing',
  'things', 'lot', 'doing', 'make', 'made', 'trying', 'going', 'around', 'much',
]);

// Minimum ts_rank for a result to count as genuinely relevant (drops the long
// tail of tangential OR-matches). Tuned per source.
// Mentors are matched on curated skill tags only (already high-precision), and
// tag ts_rank values run low, so the floor just drops pure-zero edge cases.
const MENTOR_FLOOR = 0.01;
const TOPIC_FLOOR = 0.03;
const POST_FLOOR = 0.03;

/**
 * Turn free text into an OR full-text query. websearch_to_tsquery ANDs terms by
 * default, so a multi-word theme ("career transition mentor") would require ALL
 * words to appear and match almost nobody. We OR the meaningful keywords instead
 * and rely on ts_rank to surface the best matches first.
 */
function buildSearch(text: string): string {
  const words = (text.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(
    (w) => !STOP.has(w),
  );
  return [...new Set(words)].slice(0, 10).join(' or ');
}

@Injectable()
export class CoachResourceService {
  private readonly logger = new Logger(CoachResourceService.name);
  private readonly pool: Pool;

  constructor() {
    this.pool = getPool();
  }

  /** Search real, accessible resources for this user against a free-text theme. */
  async find(userId: string, query: string): Promise<CoachResources> {
    const search = buildSearch(query);
    if (!search) return EMPTY;
    try {
      const fences = await this.fences(userId);
      const [mentors, topics, posts] = await Promise.all([
        this.mentors(userId, search, fences.mentors),
        this.topics(userId, search, fences.topics),
        this.posts(search, fences.posts),
      ]);
      return { mentors, topics, posts };
    } catch (err) {
      this.logger.warn(`resource search failed: ${String(err)}`);
      return EMPTY;
    }
  }

  // The member's geofence for each kind of resource (null: nothing limits them).
  private async fences(
    userId: string,
  ): Promise<{ mentors: Fence; topics: Fence; posts: Fence }> {
    const { rows } = await this.pool.query(
      'SELECT role, country_code, last_ip_country FROM user_profiles WHERE id = $1',
      [userId],
    );
    const p = rows[0];
    const viewer = viewerGeo({
      country: p?.country_code ?? null,
      lastIpCountry: p?.last_ip_country ?? null,
      isStaff: STAFF_ROLES.includes(p?.role),
    });
    const settings = await geofenceSettings();
    return {
      mentors: contentFence(viewer, settings, 'mentorship'),
      topics: contentFence(viewer, settings, 'global_forums'),
      posts: contentFence(viewer, settings, 'feed_posts'),
    };
  }

  private async mentors(
    userId: string,
    q: string,
    fence: Fence = null,
  ): Promise<CoachResources['mentors']> {
    // Match on SKILL TAGS (expertise/industries/job_title) — NOT the free-text
    // bio, whose prose produces weak, off-topic matches. Then keep only results
    // above the relevance floor.
    const res = await this.pool.query(
      `SELECT id, username, expertise, bio, country_code, last_ip_country FROM (
         SELECT id, username, country_code, last_ip_country,
                array_to_string(mentor_expertise, ', ') AS expertise,
                left(coalesce(mentor_bio, ''), 140) AS bio,
                mentorship_sessions_completed AS sessions,
                ts_rank(to_tsvector('english',
                  array_to_string(mentor_expertise, ' ') || ' ' ||
                  array_to_string(mentor_industries, ' ') || ' ' ||
                  coalesce(job_title, '')
                ), websearch_to_tsquery('english', $2)) AS rank
           FROM user_profiles
          WHERE is_active_mentor = true
            AND id <> $1
            AND username IS NOT NULL
            AND to_tsvector('english',
                  array_to_string(mentor_expertise, ' ') || ' ' ||
                  array_to_string(mentor_industries, ' ') || ' ' ||
                  coalesce(job_title, '')
                ) @@ websearch_to_tsquery('english', $2)
       ) s
       WHERE rank >= $3
       ORDER BY rank DESC, sessions DESC NULLS LAST
       LIMIT 12`,
      [userId, q, MENTOR_FLOOR],
    );
    // A few extra rows are read so up to three remain after the geofence.
    const rows = res.rows
      .filter((r: any) => fenceAllows(r, fence, MEMBER_ORIGIN))
      .slice(0, 3);
    return rows.map((r: any) => ({
      handle: r.username,
      expertise: r.expertise || '',
      bio: (r.bio || '').replace(/\s+/g, ' ').trim(),
      userId: r.id,
    }));
  }

  private async topics(
    userId: string,
    q: string,
    fence: Fence = null,
  ): Promise<CoachResources['topics']> {
    const res = await this.pool.query(
      `SELECT id, title, forum, scope, origin_profile_country, origin_ip_country FROM (
         SELECT t.id, t.title, f.name AS forum, t.created_at,
                t.scope, t.origin_profile_country, t.origin_ip_country,
                (t.forum_id IN (SELECT forum_id FROM forum_members WHERE user_id = $1)) AS mine,
                ts_rank(
                  to_tsvector('english', t.title || ' ' || t.content || ' ' || array_to_string(t.tags, ' ')),
                  websearch_to_tsquery('english', $2)
                ) AS rank
           FROM forum_topics t
           JOIN forums f ON f.id = t.forum_id
          WHERE t.is_deleted = false AND t.is_hidden = false
            AND f.is_hidden = false AND f.deleted_at IS NULL
            AND (
              t.forum_id IN (SELECT forum_id FROM forum_members WHERE user_id = $1)
              OR f.is_global = true
            )
            -- A Global forum limited to some countries only for members in those countries.
            AND (
              cardinality(f.allowed_countries) = 0
              OR (SELECT upper(country_code)::text FROM user_profiles WHERE id = $1)
                 = ANY (f.allowed_countries)
            )
            AND to_tsvector('english',
                  t.title || ' ' || t.content || ' ' || array_to_string(t.tags, ' ')
                ) @@ websearch_to_tsquery('english', $2)
       ) s
       WHERE rank >= $3
       ORDER BY mine DESC, rank DESC, created_at DESC
       LIMIT 16`,
      [userId, q, TOPIC_FLOOR],
    );
    // Global topics follow the geofence; topics in the member's own spaces always count.
    const rows = res.rows
      .filter((r: any) => r.scope !== 'global' || fenceAllows(r, fence))
      .slice(0, 4);
    return rows.map((r: any) => ({
      title: r.title,
      forum: r.forum,
      topicId: r.id,
    }));
  }

  private async posts(
    q: string,
    fence: Fence = null,
  ): Promise<CoachResources['posts']> {
    const res = await this.pool.query(
      `SELECT id, snippet, origin_profile_country, origin_ip_country FROM (
         SELECT id, left(content, 160) AS snippet, origin_profile_country, origin_ip_country,
                (likes_count + comments_count) AS pop,
                ts_rank(to_tsvector('english', content || ' ' || array_to_string(tags, ' ')),
                        websearch_to_tsquery('english', $1)) AS rank
           FROM feed_posts
          WHERE is_archived = false AND is_hidden = false AND visibility = 'global'
            AND to_tsvector('english', content || ' ' || array_to_string(tags, ' '))
                @@ websearch_to_tsquery('english', $1)
       ) s
       WHERE rank >= $2
       ORDER BY rank DESC, pop DESC
       LIMIT 8`,
      [q, POST_FLOOR],
    );
    const rows = res.rows.filter((r: any) => fenceAllows(r, fence)).slice(0, 2);
    return rows.map((r: any) => ({
      snippet: (r.snippet || '').replace(/\s+/g, ' ').trim(),
      postId: r.id,
    }));
  }
}

/**
 * Of the retrieved resources, return only the ones the coach actually referenced
 * in its reply — so the UI shows clickable cards for exactly what it recommended.
 */
export function pickMentioned(
  r: CoachResources,
  message: string,
): CoachResourceLinks {
  const m = message.toLowerCase();
  const mentors = r.mentors
    .filter((x) => x.handle && m.includes(x.handle.toLowerCase()))
    .map((x) => ({ handle: x.handle, expertise: x.expertise, userId: x.userId }));
  const topics = r.topics
    .filter((x) => {
      const t = x.title.toLowerCase().trim();
      if (!t) return false;
      if (m.includes(t)) return true;
      const prefix = t.slice(0, Math.min(24, t.length));
      return prefix.length >= 12 && m.includes(prefix);
    })
    .map((x) => ({ title: x.title, forum: x.forum, topicId: x.topicId }));
  const posts = r.posts
    .filter((x) => {
      const s = x.snippet.toLowerCase().slice(0, 30).trim();
      return s.length >= 15 && m.includes(s);
    })
    .map((x) => ({ snippet: x.snippet, postId: x.postId }));
  return { mentors, topics, posts };
}

/**
 * Render retrieved resources into a prompt block, or '' if nothing was found.
 * Deliberately WITHOUT the mentors' @handles — the model can't repeat a handle
 * it was never given, which guarantees clean prose; the app attaches the real
 * cards (with handles/ids) separately.
 */
export function formatResources(r: CoachResources): string {
  const parts: string[] = [];
  if (r.mentors.length) {
    parts.push(
      `${r.mentors.length} matching mentor(s) are available (their profiles will show as cards — do NOT try to name them):\n` +
        r.mentors
          .map(
            (m) =>
              `- a mentor with expertise in ${m.expertise || 'relevant areas'}`,
          )
          .join('\n'),
    );
  }
  if (r.topics.length) {
    parts.push(
      'Relevant forum discussions are available (shown as cards — refer to them generally, do not quote titles):\n' +
        r.topics.map((t) => `- a discussion in the ${t.forum} forum`).join('\n'),
    );
  }
  if (r.posts.length) {
    parts.push(
      `${r.posts.length} relevant post(s) across the platform are available (shown as cards).`,
    );
  }
  return parts.join('\n\n');
}
