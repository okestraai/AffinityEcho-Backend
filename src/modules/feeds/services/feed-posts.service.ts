import { canSeeActivity } from '../../../common/utils/activity-access';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../../database/supabase.client';
import logger from '../../../common/utils/logger.util';
import { CreatePostDto } from '../dto/create-post.dto';
import { RedisService } from '../../../common/services/redis.service';
import { EncryptionUtil } from '../../../common/utils/encryption.util';
import { IdentityRevealUtil } from '../../../common/utils/identity-reveal.util';
import { MentionService } from '../../mentions/mention.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { ContentSafetyService } from '../../content-safety/content-safety.service';
import { MSG } from '../../../common/constants/messages';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

import { SpacesService } from '../../spaces/spaces.service';
import { filterValue } from '../../../database/query-builder';
import {
  CONTENT_ORIGIN,
  applyFence,
  requestOrigin,
} from '../../geo/geo-content';
@Injectable()
export class FeedPostsService {
  private admin;

  constructor(
    private config: ConfigService,
    private redis: RedisService,
    private encryption: EncryptionUtil,
    private identityReveal: IdentityRevealUtil,
    private mentionService: MentionService,
    private notificationsService: NotificationsService,
    private contentSafety: ContentSafetyService,
    @InjectQueue('moderation') private moderationQueue: Queue,
    private spaces: SpacesService,
  ) {
    this.admin = supabaseAdmin(config);
  }

  async createPost(userId: string, dto: CreatePostDto) {
    logger.info('Creating feed post', { userId });

    try {
      const insertData: any = {
        user_id: userId,
        content: dto.content,
        visibility: dto.visibility || 'global',
        is_anonymous: dto.isAnonymous || false,
        tags: dto.tags || [],
      };

      // The space comes from the server's view of the member.
      if (dto.audience || insertData.visibility === 'company') {
        const viewer = await this.spaces.forUser(userId);
        const space = dto.audience
          ? this.spaces.audienceSpace(viewer, dto.audience)
          : viewer.company;
        if (dto.audience) insertData.visibility = space ? 'company' : 'global';
        if (space) insertData.company_name = space;
      }

      const { data: post, error } = await this.admin
        .from('feed_posts')
        .insert({ ...insertData, ...requestOrigin() })
        .select(
          `
          *,
          user_profile:user_id(
            id,
            username,
            avatar,
            bio,
            first_name_encrypted,
            last_name_encrypted,
            is_company_verified
          )
        `,
        )
        .single();

      if (error) {
        logger.error(MSG.FEED.CREATE_FAILED, { error });
        throw new BadRequestException(MSG.FEED.CREATE_FAILED);
      }

      logger.info('Post created successfully', { postId: post.id });

      // Enqueue AI moderation (fire-and-forget — never blocks the user)
      this.moderationQueue
        .add(
          'moderate',
          {
            contentType: 'feed_post',
            contentId: post.id,
            authorId: userId,
          },
          { jobId: `feed_post-${post.id}` },
        )
        .then(() => {
          logger.info('Moderation queued', {
            contentType: 'feed_post',
            contentId: post.id,
          });
        })
        .catch((mqErr) => {
          logger.warn('Failed to enqueue moderation', {
            postId: post.id,
            error: mqErr?.message || mqErr,
            stack: mqErr?.stack,
          });
        });

      await this.redis.delPattern('feeds:*');

      // Process @mentions in post content
      const usernames = this.mentionService.parseMentions(dto.content);
      if (usernames.length > 0) {
        this.mentionService.processMentions(userId, usernames, 'post', post.id);
      }

      // Notify followers about new post (skip for anonymous posts)
      if (!dto.isAnonymous) {
        this.notifyFollowers(userId, post).catch((err) =>
          logger.warn('Failed to notify followers', { error: err }),
        );
      }

      return {
        success: true,
        data: this.formatPost(post),
        message: MSG.FEED.POST_CREATED,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ForbiddenException
      )
        throw error;
      logger.error('Unexpected error creating post', { error });
      throw new BadRequestException(MSG.FEED.CREATE_FAILED);
    }
  }

  async getPostById(postId: string, userId: string) {
    logger.info('Fetching post by ID', { postId, userId });

    try {
      // Fetch post + user engagement data in parallel
      const [
        postResult,
        likeResult,
        bookmarkResult,
        shareResult,
        reactionsResult,
        allReactionsResult,
      ] = await Promise.all([
        this.admin
          .from('feed_posts')
          .select(
            `
            *,
            user_profile:user_id(
              id,
              username,
              avatar,
              bio,
              first_name_encrypted,
              last_name_encrypted,
              is_company_verified
            )
          `,
          )
          .eq('id', postId)
          .or('is_hidden.is.null,is_hidden.eq.false')
          .single(),
        this.admin
          .from('feed_likes')
          .select('id')
          .eq('user_id', userId)
          .eq('content_type', 'post')
          .eq('content_id', postId)
          .maybeSingle(),
        this.admin
          .from('feed_bookmarks')
          .select('id')
          .eq('user_id', userId)
          .eq('content_type', 'post')
          .eq('content_id', postId)
          .maybeSingle(),
        this.admin
          .from('feed_shares')
          .select('id')
          .eq('user_id', userId)
          .eq('content_type', 'post')
          .eq('content_id', postId)
          .maybeSingle(),
        this.admin
          .from('feed_reactions')
          .select('reaction_type')
          .eq('user_id', userId)
          .eq('content_id', postId),
        this.admin
          .from('feed_reactions')
          .select('reaction_type')
          .eq('content_id', postId),
      ]);

      const { data: post, error } = postResult;

      if (error || !post) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }

      // Company and Students posts are only for members of that space.
      if (post.user_id !== userId) {
        const viewer = await this.spaces.forUser(userId);
        this.spaces.assertCanSee(
          viewer,
          userId,
          {
            company_name: post.company_name,
            scope: post.visibility === 'company' ? 'local' : 'global',
          },
          'post.view',
        );
        // A public post from outside the member's geofence bubble doesn't exist for them.
        if (post.visibility !== 'company')
          await this.spaces.assertFenced(viewer, 'feed_posts', post, 'Post');
      }

      // Track view (fire-and-forget)
      this.trackView(postId, userId).catch(() => {});

      const formatted = this.formatPost(post);

      // Engagement status
      const userReactionTypes = new Set(
        (reactionsResult.data || []).map((r: any) => r.reaction_type),
      );
      const reactionCounts: Record<string, number> = {
        heard: 0,
        validated: 0,
        inspired: 0,
      };
      (allReactionsResult.data || []).forEach((r: any) => {
        if (reactionCounts[r.reaction_type] !== undefined) {
          reactionCounts[r.reaction_type]++;
        }
      });

      // Apply identity reveal
      const isOwn = post.user_id === userId;
      let shouldReveal = isOwn;
      if (!isOwn) {
        const revealedIds = await this.identityReveal.getRevealedUserIds(
          userId,
          [post.user_id],
        );
        shouldReveal = revealedIds.has(post.user_id);
      }
      if (shouldReveal) {
        const realName = this.identityReveal.decryptRealName(
          post.user_profile?.first_name_encrypted,
          post.user_profile?.last_name_encrypted,
        );
        if (realName) formatted.author.display_name = realName;
      }

      return {
        success: true,
        data: {
          ...formatted,
          user_liked: !!likeResult.data,
          user_bookmarked: !!bookmarkResult.data,
          user_shared: !!shareResult.data,
          user_reactions: {
            heard: userReactionTypes.has('heard'),
            validated: userReactionTypes.has('validated'),
            inspired: userReactionTypes.has('inspired'),
          },
          reaction_counts: reactionCounts,
        },
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException
      )
        throw error;
      logger.error(MSG.FEED.POST_FAILED, { error });
      throw new BadRequestException(MSG.FEED.POST_FAILED);
    }
  }

  // Someone else's profile shows their company and Students posts only to members of that space.
  private async visibleToViewer(
    authorId: string,
    viewerId?: string,
  ): Promise<string | null> {
    if (!viewerId || viewerId === authorId) return null;
    const viewer = await this.spaces.forUser(viewerId);
    if (viewer.isStaff) return null;
    const spaces = viewer.spaces.map(filterValue).join(',');
    return spaces
      ? `visibility.neq.company,company_name.in.(${spaces})`
      : 'visibility.neq.company';
  }

  async getUserPosts(
    userId: string,
    page: number = 1,
    limit: number = 20,
    requestingUserId?: string,
  ) {
    logger.info('Fetching user posts', { userId, page, limit });

    const offset = (page - 1) * limit;

    try {
      if (!(await canSeeActivity(this.admin, userId, requestingUserId))) {
        return {
          success: true,
          data: [],
          pagination: { page, limit, total: 0, hasMore: false },
        };
      }
      const onlyVisible = await this.visibleToViewer(userId, requestingUserId);
      let postsQuery = this.admin
        .from('feed_posts')
        .select(
          `
          *,
          user_profile:user_id(
            id,
            username,
            avatar,
            bio,
            first_name_encrypted,
            last_name_encrypted,
            is_company_verified
          )
        `,
          { count: 'exact' },
        )
        .eq('user_id', userId)
        .eq('is_archived', false)
        .or('is_hidden.is.null,is_hidden.eq.false')
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);
      if (onlyVisible) postsQuery = postsQuery.or(onlyVisible);
      // Someone else's public posts follow the viewer's geofence bubble.
      if (requestingUserId && requestingUserId !== userId)
        postsQuery = applyFence(
          postsQuery,
          await this.spaces.fenceFor(
            await this.spaces.forUser(requestingUserId),
            'feed_posts',
          ),
          CONTENT_ORIGIN,
          'visibility.eq.company',
        );
      const { data: posts, error, count } = await postsQuery;

      if (error) {
        logger.error('Failed to fetch user posts', { error });
        throw new BadRequestException(MSG.FEED.POSTS_FAILED);
      }

      let formatted = (posts || []).map((p: any) => this.formatPost(p));

      // Filter out hidden posts when viewed by someone else
      const viewerId = requestingUserId || userId;
      if (viewerId !== userId) {
        const hiddenIds = await this.contentSafety.getHiddenContentIds(
          viewerId,
          'post',
        );
        if (hiddenIds.length > 0) {
          const hiddenSet = new Set(hiddenIds);
          formatted = formatted.filter((p: any) => !hiddenSet.has(p.id));
        }
      }

      // Apply identity reveal for the author
      const isOwnPosts = viewerId === userId;

      if (formatted.length > 0) {
        let revealedIds = new Set<string>();
        if (!isOwnPosts) {
          revealedIds = await this.identityReveal.getRevealedUserIds(viewerId, [
            userId,
          ]);
        }

        const shouldReveal = isOwnPosts || revealedIds.has(userId);
        if (shouldReveal && posts && posts.length > 0) {
          const profile = posts[0].user_profile;
          const realName = this.identityReveal.decryptRealName(
            profile?.first_name_encrypted,
            profile?.last_name_encrypted,
          );
          if (realName) {
            formatted.forEach((p: any) => {
              p.author.display_name = realName;
            });
          }
        }
      }

      return {
        success: true,
        data: formatted,
        pagination: {
          page,
          limit,
          total: count || 0,
          hasMore: (count || 0) > offset + limit,
        },
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      logger.error('Unexpected error fetching user posts', { error });
      throw new BadRequestException(MSG.FEED.POSTS_FAILED);
    }
  }

  async updatePost(
    postId: string,
    userId: string,
    dto: Partial<CreatePostDto>,
  ) {
    logger.info('Updating post', { postId, userId });

    try {
      // Verify ownership
      const { data: existing } = await this.admin
        .from('feed_posts')
        .select('user_id')
        .eq('id', postId)
        .single();

      if (!existing) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }

      if (existing.user_id !== userId) {
        throw new ForbiddenException(MSG.FEED.NOT_YOUR_POST);
      }

      const updateData: any = {
        updated_at: new Date().toISOString(),
        is_edited: true,
      };

      if (dto.content) updateData.content = dto.content;
      if (dto.visibility) updateData.visibility = dto.visibility;
      if (dto.tags !== undefined) updateData.tags = dto.tags;

      const { data: post, error } = await this.admin
        .from('feed_posts')
        .update(updateData)
        .eq('id', postId)
        .select(
          `
          *,
          user_profile:user_id(
            id,
            username,
            avatar,
            bio,
            first_name_encrypted,
            last_name_encrypted,
            is_company_verified
          )
        `,
        )
        .single();

      if (error) {
        logger.error(MSG.FEED.UPDATE_FAILED, { error });
        throw new BadRequestException(MSG.FEED.UPDATE_FAILED);
      }

      await this.redis.delPattern('feeds:*');

      return {
        success: true,
        data: this.formatPost(post),
        message: MSG.FEED.POST_UPDATED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error('Unexpected error updating post', { error });
      throw new BadRequestException(MSG.FEED.UPDATE_FAILED);
    }
  }

  async deletePost(postId: string, userId: string) {
    logger.info('Deleting post', { postId, userId });

    try {
      // Verify ownership
      const { data: existing } = await this.admin
        .from('feed_posts')
        .select('user_id, is_archived')
        .eq('id', postId)
        .single();

      if (!existing) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }
      if (existing.is_archived) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }
      if (existing.user_id !== userId) {
        throw new ForbiddenException(MSG.FEED.CANT_DELETE);
      }

      const now = new Date().toISOString();

      // 1. Collect all comment IDs for this post
      const { data: comments } = await this.admin
        .from('feed_comments')
        .select('id')
        .eq('content_type', 'post')
        .eq('content_id', postId);

      if (comments && comments.length > 0) {
        const commentIds = comments.map((c: any) => c.id);

        // 2. Delete reactions for comments
        await this.admin
          .from('feed_reactions')
          .delete()
          .in('content_id', commentIds);

        // 3. Soft-delete comments
        await this.admin
          .from('feed_comments')
          .update({ is_deleted: true, deleted_at: now })
          .eq('content_type', 'post')
          .eq('content_id', postId);
      }

      // 4. Delete post reactions, likes, bookmarks, shares
      await this.admin.from('feed_reactions').delete().eq('content_id', postId);
      await this.admin
        .from('feed_likes')
        .delete()
        .eq('content_type', 'post')
        .eq('content_id', postId);
      await this.admin
        .from('feed_bookmarks')
        .delete()
        .eq('content_type', 'post')
        .eq('content_id', postId);
      await this.admin
        .from('feed_shares')
        .delete()
        .eq('content_type', 'post')
        .eq('content_id', postId);

      // 5. Soft delete by archiving (keep existing pattern)
      const { error } = await this.admin
        .from('feed_posts')
        .update({ is_archived: true })
        .eq('id', postId);

      if (error) {
        logger.error(MSG.FEED.DELETE_FAILED, { error });
        throw new BadRequestException(MSG.FEED.DELETE_FAILED);
      }

      await this.redis.delPattern('feeds:*');

      return {
        success: true,
        message: MSG.FEED.POST_DELETED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error('Unexpected error deleting post', { error });
      throw new BadRequestException(MSG.FEED.DELETE_FAILED);
    }
  }

  async pinPost(postId: string, userId: string) {
    logger.info('Pinning post', { postId, userId });

    try {
      const { data: existing } = await this.admin
        .from('feed_posts')
        .select('user_id')
        .eq('id', postId)
        .single();

      if (!existing) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }

      if (existing.user_id !== userId) {
        throw new ForbiddenException(MSG.FEED.CANT_PIN);
      }

      const { error } = await this.admin
        .from('feed_posts')
        .update({ is_pinned: true })
        .eq('id', postId);

      if (error) {
        throw new BadRequestException(MSG.FEED.PIN_FAILED);
      }

      await this.redis.delPattern('feeds:*');

      return {
        success: true,
        message: MSG.FEED.POST_PINNED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error('Unexpected error pinning post', { error });
      throw new BadRequestException(MSG.FEED.PIN_FAILED);
    }
  }

  async unpinPost(postId: string, userId: string) {
    logger.info('Unpinning post', { postId, userId });

    try {
      const { data: existing } = await this.admin
        .from('feed_posts')
        .select('user_id')
        .eq('id', postId)
        .single();

      if (!existing) {
        throw new NotFoundException(MSG.FEED.POST_NOT_FOUND);
      }

      if (existing.user_id !== userId) {
        throw new ForbiddenException(MSG.FEED.CANT_PIN);
      }

      const { error } = await this.admin
        .from('feed_posts')
        .update({ is_pinned: false })
        .eq('id', postId);

      if (error) {
        throw new BadRequestException(MSG.FEED.UNPIN_FAILED);
      }

      await this.redis.delPattern('feeds:*');

      return {
        success: true,
        message: MSG.FEED.POST_UNPINNED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ForbiddenException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error('Unexpected error unpinning post', { error });
      throw new BadRequestException(MSG.FEED.UNPIN_FAILED);
    }
  }

  private async trackView(postId: string, userId: string) {
    try {
      // Insert or ignore if already viewed
      await this.admin.from('feed_views').upsert(
        {
          user_id: userId,
          content_type: 'post',
          content_id: postId,
        },
        { onConflict: 'user_id,content_type,content_id' },
      );

      // Increment view count
      const { error: rpcError } = await this.admin.rpc(
        'increment_feed_post_views',
        {
          post_id: postId,
        },
      );

      if (rpcError) {
        // Fallback if RPC doesn't exist
        const { data: current } = await this.admin
          .from('feed_posts')
          .select('views_count')
          .eq('id', postId)
          .single();
        await this.admin
          .from('feed_posts')
          .update({ views_count: (current?.views_count || 0) + 1 })
          .eq('id', postId);
      }
    } catch (error) {
      logger.warn('Failed to track view', { error });
    }
  }

  private async notifyFollowers(authorId: string, post: any) {
    try {
      const { data: followers } = await this.admin
        .from('user_follows')
        .select('follower_id')
        .eq('following_id', authorId);

      if (!followers?.length) return;

      const authorName = post.user_profile?.username || 'Someone';

      const notifications = followers.map((f: any) => ({
        user_id: f.follower_id,
        actor_id: authorId,
        type: 'followed_user_post',
        title: 'New Post',
        message: `${authorName} shared a new post`,
        action_url: `/feeds/post/${post.id}`,
        reference_id: post.id,
        reference_type: 'feed_post',
        metadata: {},
        delivery_method: ['in_app'],
      }));

      await this.notificationsService.createBulkNotifications(notifications);
    } catch (error) {
      logger.warn('Failed to notify followers about new post', { error });
    }
  }

  private formatPost(post: any) {
    return {
      id: post.id,
      user_id: post.user_id,
      content: post.content,
      visibility: post.visibility,
      is_anonymous: post.is_anonymous,
      tags: post.tags,
      likes_count: post.likes_count,
      comments_count: post.comments_count,
      shares_count: post.shares_count,
      views_count: post.views_count,
      is_pinned: post.is_pinned,
      is_archived: post.is_archived,
      created_at: post.created_at,
      updated_at: post.updated_at,
      author: {
        // Anonymous hides the real name, not the username.
        display_name: post.user_profile?.username || 'Anonymous',
        bio: post.is_anonymous ? null : post.user_profile?.bio || null,
        avatar: post.user_profile?.avatar || '👤',
        is_company_verified: post.is_anonymous
          ? false
          : post.user_profile?.is_company_verified || false,
      },
    };
  }
}
