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

export interface UserSpaces {
  // The current company space, or null when the member has no company.
  company: string | null;
  // Every space the member belongs to: current company, past companies and Students.
  spaces: string[];
  isStudent: boolean;
  isStaff: boolean;
  // ISO alpha-2 country from the profile, uppercase, or null when not set.
  country: string | null;
}

// A forum that may be limited to some countries; an empty or missing list means every country.
export interface CountryLimited {
  allowed_countries?: string[] | null;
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
        'role, company_encrypted, company_type, company_alumni_encrypted, is_student, country_code',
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
      country:
        typeof profile.country_code === 'string' && profile.country_code.trim()
          ? profile.country_code.trim().toUpperCase()
          : null,
    };
  }

  // A country-limited Global forum is seen only by members in those countries (and staff).
  // Members with no country see only forums open to every country.
  canSeeCountry(user: UserSpaces, forum: CountryLimited): boolean {
    const allowed = forum.allowed_countries ?? [];
    if (!allowed.length || user.isStaff) return true;
    return !!user.country && allowed.includes(user.country);
  }

  // Country-limited forums this member can't see; their topics are left out of every list.
  async hiddenForumIds(user: UserSpaces): Promise<string[]> {
    if (user.isStaff) return [];
    const { data } = await this.admin
      .from('forums')
      .select('id, allowed_countries')
      .eq('is_global', true)
      .is('deleted_at', null);
    return (data ?? [])
      .filter((f: { allowed_countries?: string[] | null }) => !this.canSeeCountry(user, f))
      .map((f: { id: string }) => f.id);
  }

  // A forum outside the member's countries doesn't exist for them, always (not tied to enforcement).
  assertCountry(user: UserSpaces, forum: CountryLimited) {
    if (!this.canSeeCountry(user, forum))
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
        'id, name, is_global, is_shared, is_other_topics, company_name, is_hidden, is_locked, deleted_at, topic_count, allowed_countries',
      )
      .eq('id', forumId)
      .maybeSingle();
    const user = await this.forUser(userId);
    if (!forum || (!user.isStaff && (forum.is_hidden || forum.deleted_at)))
      throw new NotFoundException('Forum not found');
    this.assertCountry(user, forum);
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

  // 404s a topic whose forum is limited to countries the viewer isn't in (no viewer: no country).
  async assertTopicCountry(user: UserSpaces | null, forumId?: string | null) {
    if (!forumId || user?.isStaff) return;
    const { data: forum } = await this.admin
      .from('forums')
      .select('allowed_countries')
      .eq('id', forumId)
      .maybeSingle();
    const allowed: string[] = forum?.allowed_countries ?? [];
    if (allowed.length && !(user?.country && allowed.includes(user.country)))
      throw new NotFoundException('Topic not found');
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
