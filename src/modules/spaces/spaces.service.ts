import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../database/supabase.client';
import { EncryptionUtil } from '../../common/utils/encryption.util';
import logger from '../../common/utils/logger.util';
import {
  Audience,
  OTHERS_SPACE,
  STAFF_ROLES,
  STUDENTS_SPACE,
} from './spaces.constants';
import {
  GeoSectionName,
  geofenceSettings,
} from '../geo/geofence-settings';
import { insideFence, sectionOpen, viewerGeo } from '../geo/geo-match';

export interface UserSpaces {
  // The current company space, or null when the member has no company.
  company: string | null;
  // Every space the member belongs to: current company, past companies and Students.
  spaces: string[];
  isStudent: boolean;
  isStaff: boolean;
  // ISO alpha-2 country from the profile, uppercase, or null when not set.
  country: string | null;
  // The country of the member's last request by IP, for when there is no request (sockets).
  lastIpCountry?: string | null;
}

// A Global forum's geofence: region-level (allowed_regions) or country-level (allowed_countries),
// decided by the profile country, the IP location or either. Empty lists mean everyone.
export interface CountryLimited {
  allowed_countries?: string[] | null;
  allowed_regions?: string[] | null;
  geo_source?: string | null;
}

// The error a member gets in a section geofenced away from them.
export function geoRestricted(): ForbiddenException {
  return new ForbiddenException({
    message: 'Not available in your region',
    code: 'GEO_RESTRICTED',
  });
}

// Anything that lives in a space: a forum, topic, nook or feed post.
export interface SpaceItem {
  company_name?: string | null;
  is_global?: boolean | null;
  is_shared?: boolean | null;
  scope?: string | null;
}

@Injectable()
export class SpacesService {
  private admin;
  readonly enforce: boolean;

  constructor(
    config: ConfigService,
    private readonly encryption: EncryptionUtil,
  ) {
    this.admin = supabaseAdmin(config);
    this.enforce = config.get<string>('SHELL_ACCESS_ENFORCE') === 'true';
  }

  // The server's own view of a member's spaces; the space an app sends is never trusted.
  async forUser(userId: string): Promise<UserSpaces> {
    const { data: profile } = await this.admin
      .from('user_profiles')
      .select(
        'role, company_encrypted, company_type, company_alumni_encrypted, is_student, country_code, last_ip_country',
      )
      .eq('id', userId)
      .maybeSingle();
    const none: UserSpaces = {
      company: null,
      spaces: [],
      isStudent: false,
      isStaff: false,
      country: null,
    };
    if (!profile) return none;

    const isStaff = STAFF_ROLES.includes(profile.role);
    const isStudent = profile.is_student === true;
    // A typed company has no space of its own, so its members use Others.
    const company =
      profile.company_type === 'other' && profile.company_encrypted
        ? OTHERS_SPACE
        : this.decrypt(profile.company_encrypted);

    const spaces: string[] = [];
    if (company) spaces.push(company);
    if (Array.isArray(profile.company_alumni_encrypted)) {
      for (const value of profile.company_alumni_encrypted) {
        const name = this.decrypt(value);
        if (name) spaces.push(name);
      }
    }
    if (isStudent) spaces.push(STUDENTS_SPACE);

    return {
      company,
      spaces: unique(spaces),
      isStudent,
      isStaff,
      country: upperOrNull(profile.country_code),
      lastIpCountry: upperOrNull(profile.last_ip_country),
    };
  }

  // A geofenced Global forum is seen only by members inside its regions or countries (and staff).
  // Members with no known location see only forums open to everyone.
  // With IP location switched off (the default), the profile country decides.
  canSeeCountry(
    user: UserSpaces,
    forum: CountryLimited,
    ipEnabled = false,
  ): boolean {
    return insideFence(
      viewerGeo(user),
      {
        regions: forum.allowed_regions,
        countries: forum.allowed_countries,
        source: forum.geo_source,
      },
      ipEnabled,
    );
  }

  // Whether a whole section is open to this member under the admin's geofence rules.
  async sectionOpen(
    user: UserSpaces | null,
    section: GeoSectionName,
  ): Promise<boolean> {
    if (user?.isStaff) return true;
    return sectionOpen(viewerGeo(user), await geofenceSettings(), section);
  }

  // 403 GEO_RESTRICTED when a section is geofenced away from this member.
  async assertSection(user: UserSpaces | null, section: GeoSectionName) {
    if (!(await this.sectionOpen(user, section))) throw geoRestricted();
  }

  // The same by user id; skips the profile lookup when no enabled rule covers the section.
  async assertSectionFor(userId: string, section: GeoSectionName) {
    const settings = await geofenceSettings();
    if (!settings.rules.some((r) => r.enabled && r.sections.includes(section)))
      return;
    await this.assertSection(await this.forUser(userId), section);
  }

  // Geofenced forums this member can't see; their topics are left out of every list.
  // With the Global forums section geofenced away, that is every Global forum.
  async hiddenForumIds(user: UserSpaces): Promise<string[]> {
    if (user.isStaff) return [];
    const settings = await geofenceSettings();
    const { data } = await this.admin
      .from('forums')
      .select('id, allowed_countries, allowed_regions, geo_source')
      .eq('is_global', true)
      .is('deleted_at', null);
    const globalClosed = !sectionOpen(viewerGeo(user), settings, 'global_forums');
    return (data ?? [])
      .filter(
        (f: CountryLimited) =>
          globalClosed || !this.canSeeCountry(user, f, settings.ip_enabled),
      )
      .map((f: { id: string }) => f.id);
  }

  // A forum outside the member's geofence doesn't exist for them, always (not tied to enforcement).
  async assertCountry(user: UserSpaces, forum: CountryLimited & { is_global?: boolean | null }) {
    if (user.isStaff) return;
    const settings = await geofenceSettings();
    if (forum.is_global && !sectionOpen(viewerGeo(user), settings, 'global_forums'))
      throw geoRestricted();
    if (!this.canSeeCountry(user, forum, settings.ip_enabled))
      throw new NotFoundException('Forum not found');
  }

  // Global, Shared and global-scope items are open to every member.
  canSee(user: UserSpaces, item: SpaceItem): boolean {
    if (user.isStaff) return true;
    if (item.is_shared || item.is_global) return true;
    if (!item.company_name) return item.scope !== 'local';
    return this.inSpace(user, item.company_name);
  }

  inSpace(user: UserSpaces, spaceName: string): boolean {
    if (user.isStaff) return true;
    const wanted = spaceName.trim().toLowerCase();
    return user.spaces.some((s) => s.toLowerCase() === wanted);
  }

  // Refuses an item outside the member's spaces. Until enforcement is on it only logs.
  assertCanSee(
    user: UserSpaces,
    userId: string,
    item: SpaceItem,
    action: string,
  ): void {
    if (this.canSee(user, item)) return;
    this.refuse(userId, item.company_name ?? null, action);
  }

  assertInSpace(
    user: UserSpaces,
    userId: string,
    spaceName: string,
    action: string,
  ): void {
    if (this.inSpace(user, spaceName)) return;
    this.refuse(userId, spaceName, action);
  }

  // The space a new post goes to, from the audience the member picked.
  audienceSpace(user: UserSpaces, audience: Audience): string | null {
    if (audience === 'everyone') return null;
    if (audience === 'students') {
      if (!user.isStudent)
        throw new ForbiddenException('Only students can post to Students');
      return STUDENTS_SPACE;
    }
    if (!user.company)
      throw new BadRequestException(
        'Add your company to your profile to post to your company',
      );
    return user.company;
  }

  // Loads a forum a member is acting on. Hidden and deleted forums don't exist for members.
  async forumFor(userId: string, forumId: string, action: string) {
    const { data: forum } = await this.admin
      .from('forums')
      .select(
        'id, name, is_global, is_shared, is_other_topics, company_name, is_hidden, is_locked, deleted_at, topic_count, allowed_countries, allowed_regions, geo_source',
      )
      .eq('id', forumId)
      .maybeSingle();
    const user = await this.forUser(userId);
    if (!forum || (!user.isStaff && (forum.is_hidden || forum.deleted_at)))
      throw new NotFoundException('Forum not found');
    await this.assertCountry(user, forum);
    this.assertCanSee(user, userId, forum, action);
    return { forum, user };
  }

  // Checks a member may see a topic, from the topic's own space and its forum's countries.
  async assertTopic(userId: string, topicId: string, action: string) {
    const { data: topic } = await this.admin
      .from('forum_topics')
      .select('id, company_name, scope, forum_id')
      .eq('id', topicId)
      .maybeSingle();
    if (!topic) return;
    const user = await this.forUser(userId);
    await this.assertTopicCountry(user, topic.forum_id);
    this.assertCanSee(user, userId, topic, action);
  }

  // Refuses a topic whose forum is geofenced away from the viewer (no viewer: no profile country,
  // the request's IP location only): 403 GEO_RESTRICTED for a closed Global forums section,
  // 404 for a forum outside its own regions or countries.
  async assertTopicCountry(user: UserSpaces | null, forumId?: string | null) {
    if (!forumId || user?.isStaff) return;
    const { data: forum } = await this.admin
      .from('forums')
      .select('is_global, allowed_countries, allowed_regions, geo_source')
      .eq('id', forumId)
      .maybeSingle();
    if (!forum) return;
    const settings = await geofenceSettings();
    const viewer = viewerGeo(user);
    if (forum.is_global && !sectionOpen(viewer, settings, 'global_forums'))
      throw geoRestricted();
    const inside = insideFence(
      viewer,
      {
        regions: forum.allowed_regions,
        countries: forum.allowed_countries,
        source: forum.geo_source,
      },
      settings.ip_enabled,
    );
    if (!inside) throw new NotFoundException('Topic not found');
  }

  // Checks a member may see a nook, from its own space.
  async assertNook(userId: string, nookId: string, action: string) {
    const { data: nook } = await this.admin
      .from('nooks')
      .select('id, scope, company_name')
      .eq('id', nookId)
      .maybeSingle();
    if (!nook) return;
    const user = await this.forUser(userId);
    this.assertCanSee(user, userId, nook, action);
  }

  // Checks a member may see a comment, from its topic's space.
  async assertComment(userId: string, commentId: string, action: string) {
    const { data: comment } = await this.admin
      .from('forum_comments')
      .select('topic_id')
      .eq('id', commentId)
      .maybeSingle();
    if (comment?.topic_id)
      await this.assertTopic(userId, comment.topic_id, action);
  }

  // Checks the item behind a feed like, reaction, comment, share or bookmark.
  async assertContent(
    userId: string,
    contentType: string,
    contentId: string,
    action: string,
  ) {
    if (contentType === 'topic')
      return this.assertTopic(userId, contentId, action);
    // Nooks and public posts are whole sections an admin can geofence.
    if (contentType === 'nook' || contentType === 'nook_message')
      await this.assertSectionFor(userId, 'nooks');
    if (contentType === 'post')
      await this.assertSectionFor(userId, 'feed_posts');
    if (contentType === 'nook')
      return this.assertNook(userId, contentId, action);
    if (contentType === 'nook_message') {
      const { data: message } = await this.admin
        .from('nook_messages')
        .select('nook_id')
        .eq('id', contentId)
        .maybeSingle();
      if (message?.nook_id)
        await this.assertNook(userId, message.nook_id, action);
      return;
    }
    if (contentType === 'post') {
      const { data: post } = await this.admin
        .from('feed_posts')
        .select('user_id, visibility, company_name')
        .eq('id', contentId)
        .maybeSingle();
      if (!post || post.user_id === userId) return;
      const user = await this.forUser(userId);
      this.assertCanSee(
        user,
        userId,
        {
          company_name: post.company_name,
          scope: post.visibility === 'company' ? 'local' : 'global',
        },
        action,
      );
    }
  }

  // Forums members can't see; their topics are left out of every list.
  async closedForumIds(): Promise<string[]> {
    const { data } = await this.admin
      .from('forums')
      .select('id')
      .or('is_hidden.is.true,deleted_at.gt.1970-01-01');
    return (data ?? []).map((f: { id: string }) => f.id);
  }

  // Every forum whose topics a viewer must not see in lists: hidden or deleted forums, plus
  // country-limited ones outside the viewer's country. No viewer means no country.
  async unseenForumIds(user?: UserSpaces | null): Promise<string[]> {
    const viewer: UserSpaces = user ?? {
      company: null,
      spaces: [],
      isStudent: false,
      isStaff: false,
      country: null,
    };
    const [closed, hidden] = await Promise.all([
      this.closedForumIds(),
      this.hiddenForumIds(viewer),
    ]);
    return [...new Set([...closed, ...hidden])];
  }

  private refuse(userId: string, space: string | null, action: string) {
    logger.warn('Space access refused', {
      userId,
      space,
      action,
      enforced: this.enforce,
    });
    if (this.enforce) {
      throw new ForbiddenException("You don't have access to this space");
    }
  }

  private decrypt(value: string | null | undefined): string | null {
    if (!value) return null;
    try {
      return this.encryption.decrypt(value) || null;
    } catch {
      return null;
    }
  }
}

function unique(names: string[]): string[] {
  const seen = new Set<string>();
  return names.filter((n) => {
    const key = n.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function upperOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim()
    ? value.trim().toUpperCase()
    : null;
}
