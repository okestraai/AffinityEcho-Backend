import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { supabaseAdmin } from '../../../database/supabase.client';
import logger from '../../../common/utils/logger.util';
import {
  DeactivateAccountDto,
  DeleteAccountDto,
} from '../dto/update-profile.dto';
import { USER_PROFILE_OWN_FIELDS } from '../../../common/constants/select-fields';
import { MSG } from '../../../common/constants/messages';

@Injectable()
export class UserAccountService {
  private admin;

  constructor(private config: ConfigService) {
    this.admin = supabaseAdmin(config);
  }

  // ============ ACCOUNT DEACTIVATION ============

  async deactivateAccount(userId: string, dto: DeactivateAccountDto) {
    logger.info('Deactivating account', { userId });

    try {
      // Verify user exists
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select('id, is_deactivated')
        .eq('id', userId)
        .single();

      if (userError || !user) {
        throw new NotFoundException(MSG.USER.NOT_FOUND);
      }

      if (user.is_deactivated) {
        throw new BadRequestException(MSG.USER.ALREADY_DEACTIVATED);
      }

      // Deactivate account
      const { error } = await this.admin
        .from('user_profiles')
        .update({
          is_deactivated: true,
          deactivation_reason: dto.reason || null,
          deactivated_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (error) {
        throw new BadRequestException(MSG.USER.DEACTIVATE_FAILED);
      }

      // Log the deactivation
      logger.info('Account deactivated', {
        userId,
        reason: dto.reason,
        timestamp: new Date().toISOString(),
      });

      return {
        success: true,
        message:
          'Account deactivated successfully. You can reactivate it by logging in again.',
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error(MSG.USER.DEACTIVATE_FAILED, { error });
      throw new BadRequestException(MSG.USER.DEACTIVATE_FAILED);
    }
  }

  async reactivateAccount(userId: string) {
    logger.info('Reactivating account', { userId });

    try {
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select('id, is_deactivated')
        .eq('id', userId)
        .single();

      if (userError || !user) {
        throw new NotFoundException(MSG.USER.NOT_FOUND);
      }

      if (!user.is_deactivated) {
        throw new BadRequestException(MSG.USER.NOT_DEACTIVATED);
      }

      const { error } = await this.admin
        .from('user_profiles')
        .update({
          is_deactivated: false,
          deactivation_reason: null,
          deactivated_at: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (error) {
        throw new BadRequestException(MSG.USER.REACTIVATE_FAILED);
      }

      logger.info('Account reactivated', { userId });

      return {
        success: true,
        message: MSG.USER.ACCOUNT_REACTIVATED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error(MSG.USER.REACTIVATE_FAILED, { error });
      throw new BadRequestException(MSG.USER.REACTIVATE_FAILED);
    }
  }

  // ============ ACCOUNT DELETION ============

  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    logger.info('Deleting account', { userId });

    try {
      // Verify password or confirmation
      if (!dto.confirmDeletion) {
        throw new BadRequestException(MSG.USER.DELETE_CONFIRM);
      }

      // Verify user exists
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select('id, email, username')
        .eq('id', userId)
        .single();

      if (userError || !user) {
        throw new NotFoundException(MSG.USER.NOT_FOUND);
      }

      // Instead of hard delete, mark as deleted and anonymize data
      const anonymousEmail = `deleted_${userId}@deleted.user`;
      const anonymousUsername = `deleted_user_${userId.substring(0, 8)}`;

      const { error } = await this.admin
        .from('user_profiles')
        .update({
          email: anonymousEmail,
          username: anonymousUsername,
          // The avatar column can't be empty, so deleted accounts get the anonymous one.
          avatar: '👤',
          first_name_encrypted: null,
          company_encrypted: null,
          company_alumni_encrypted: null,
          school_alumni_encrypted: null,
          career_level_encrypted: null,
          affinity_tags_encrypted: null,
          // Lets the same Google or Apple account sign up again later.
          google_id: null,
          apple_id: null,
          last_name_encrypted: null,
          race_encrypted: null,
          gender_encrypted: null,
          school_encrypted: null,
          password_hash: null,
          bio: null,
          job_title: null,
          location: null,
          skills: [],
          linkedin_url: null,
          is_deleted: true,
          deleted_at: new Date().toISOString(),
          deletion_reason: dto.reason || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (error) {
        throw new BadRequestException(MSG.USER.DELETE_FAILED);
      }

      // Log the deletion (no PII — email/username already anonymized above)
      logger.warn('Account deleted', {
        userId,
        reason: dto.reason,
        timestamp: new Date().toISOString(),
      });

      return {
        success: true,
        message: MSG.USER.ACCOUNT_DELETED,
      };
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      logger.error(MSG.USER.DELETE_FAILED, { error });
      throw new BadRequestException(MSG.USER.DELETE_FAILED);
    }
  }

  // ============ CHANGE PASSWORD ============

  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ) {
    logger.info('Changing password', { userId });

    try {
      // Get user with password hash
      const bcrypt = await import('bcrypt');
      const { data: profile, error: profileError } = await this.admin
        .from('user_profiles')
        .select('email, password_hash')
        .eq('id', userId)
        .single();

      if (profileError || !profile?.email) {
        throw new BadRequestException(MSG.USER.NOT_FOUND);
      }

      if (!profile.password_hash) {
        throw new BadRequestException(
          'Cannot change password for OAuth-only accounts.',
        );
      }

      // Verify current password
      const isValid = await bcrypt.compare(
        currentPassword,
        profile.password_hash,
      );
      if (!isValid) {
        throw new BadRequestException(MSG.AUTH.PASSWORD_INCORRECT);
      }

      // Hash and update new password
      const newHash = await bcrypt.hash(newPassword, 12);
      const { error: updateError } = await this.admin
        .from('user_profiles')
        .update({
          password_hash: newHash,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (updateError) {
        logger.error('Password update failed', {
          userId,
          error: updateError.message,
        });
        throw new BadRequestException(MSG.USER.DEACTIVATE_FAILED);
      }

      logger.info('Password changed successfully', { userId });

      return {
        success: true,
        message: MSG.USER.PASSWORD_CHANGED,
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      logger.error(MSG.USER.DEACTIVATE_FAILED, { error });
      throw new BadRequestException(MSG.USER.DEACTIVATE_FAILED);
    }
  }

  // ============ DATA EXPORT ============

  async exportUserData(userId: string, category: string = 'all') {
    logger.info('Exporting user data', { userId, category });

    try {
      // Always fetch profile as base
      const { data: profile } = await this.admin
        .from('user_profiles')
        .select(USER_PROFILE_OWN_FIELDS)
        .eq('id', userId)
        .single();

      if (!profile) {
        throw new NotFoundException(MSG.USER.NOT_FOUND);
      }

      const exportData: any = {
        exportDate: new Date().toISOString(),
        category,
      };

      // Profile data
      if (category === 'all' || category === 'profile') {
        exportData.profile = {
          id: profile.id,
          email: profile.email,
          username: profile.username,
          avatar: profile.avatar,
          bio: profile.bio,
          jobTitle: profile.job_title,
          location: profile.location,
          skills: profile.skills,
          linkedinUrl: profile.linkedin_url,
          badges: profile.badges,
          createdAt: profile.created_at,
          stats: {
            totalPosts: profile.total_posts,
            totalComments: profile.total_comments,
            helpfulVotesReceived: profile.helpful_votes_received,
            reputationScore: profile.reputation_score,
          },
        };
      }

      // Posts data
      if (category === 'all' || category === 'posts') {
        const { data: posts } = await this.admin
          .from('feed_posts')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        const { data: topics } = await this.admin
          .from('forum_topics')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        const { data: referralPosts } = await this.admin
          .from('referral_posts')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        exportData.posts = {
          feedPosts: posts || [],
          forumTopics: topics || [],
          referralPosts: referralPosts || [],
        };
      }

      // Comments data
      if (category === 'all' || category === 'comments') {
        const { data: forumComments } = await this.admin
          .from('forum_comments')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        const { data: feedComments } = await this.admin
          .from('feed_comments')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        exportData.comments = {
          forumComments: forumComments || [],
          feedComments: feedComments || [],
        };
      }

      // Connections data
      if (category === 'all' || category === 'connections') {
        const { data: connections } = await this.admin
          .from('referral_connections')
          .select('*')
          .or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)
          .order('created_at', { ascending: false });

        const { data: followers } = await this.admin
          .from('user_follows')
          .select('*')
          .or(`follower_id.eq.${userId},following_id.eq.${userId}`);

        const { data: nookMemberships } = await this.admin
          .from('nook_members')
          .select('nook_id, joined_at')
          .eq('user_id', userId);

        exportData.connections = {
          referralConnections: connections || [],
          follows: followers || [],
          nookMemberships: nookMemberships || [],
        };
      }

      // Activity data
      if (category === 'all' || category === 'activity') {
        const { data: notifications } = await this.admin
          .from('notifications')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(100);

        const { data: likes } = await this.admin
          .from('feed_likes')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        const { data: bookmarks } = await this.admin
          .from('feed_bookmarks')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false });

        exportData.activity = {
          notifications: notifications || [],
          likes: likes || [],
          bookmarks: bookmarks || [],
        };
      }

      logger.info('User data exported successfully', { userId, category });

      return {
        success: true,
        data: exportData,
        message: `User data exported successfully (category: ${category})`,
      };
    } catch (error) {
      if (error instanceof NotFoundException) throw error;
      logger.error(MSG.USER.EXPORT_FAILED, { error });
      throw new BadRequestException(MSG.USER.EXPORT_FAILED);
    }
  }
}
