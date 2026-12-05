import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  Optional,
  ServiceUnavailableException,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { supabaseAdmin } from '../../../database/supabase.client';
import * as bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';
import { EncryptionUtil } from '../../../common/utils/encryption.util';
import { AvatarGenerator } from '../../../common/utils/avatar-generator.util';
import { EmailService } from '../../../common/utils/email/email.service';
import { SignupDto } from '../dto/signup.dto';
import { LoginDto } from '../dto/login.dto';
import { SendOtpDto } from '../dto/otp.dto';
import { ForgotPasswordDto } from '../dto/forgot-password.dto';
import { ResetPasswordWithOtpDto } from '../dto/reset-password.dto';
import { RefreshTokenDto } from '../dto/password.dto';
import { OnboardingDataDto } from '../dto/onboarding.dto';
import logger from '../../../common/utils/logger.util';
import { trackServerEvent } from '../../analytics/server-events';
import { UserProfileResponse } from '../interfaces/user-profile.interface';
import { OnboardingService } from './onboarding.service';
import { MSG } from '../../../common/constants/messages';
import { RedisService } from '../../../common/services/redis.service';
import { AttemptCounter } from '../../../common/utils/attempt-counter';
import { OtpStore, OtpType, newOtp } from '../../../common/utils/otp-store';
import { SendCodeDto, VerifyCodeDto } from '../dto/code-login.dto';
import {
  adminTimeoutMinutes,
  isAdminRole,
  setAdminSession,
} from '../../../common/utils/admin-session';

// Email sign-in codes: valid 10 minutes, 5 tries each, and 3 sends every 5 minutes.
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_MAX_TRIES = 5;
const LOGIN_CODE_MAX_SENDS = 3;
const LOGIN_CODE_SEND_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_CODE_TRIES_PER_HOUR = 15;
const LOGIN_CODE_TRIES_PER_DAY = 40;
import { splitEthnicities } from '../../../common/constants/onboarding-options';

@Injectable()
export class AuthService {
  private admin;
  // Email codes, kept in Redis so every server sees them.
  private otpStore: OtpStore;
  private readonly MAX_OTP_ATTEMPTS = 3;
  private readonly OTP_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
  // Wrong guesses per email, kept apart from the code so a new code doesn't reset them.
  private readonly otpGuesses: AttemptCounter;

  constructor(
    private config: ConfigService,
    private jwt: JwtService,
    private encryption: EncryptionUtil,
    private emailService: EmailService,
    private onboardingService: OnboardingService,
    @Optional() redis?: RedisService,
  ) {
    this.admin = supabaseAdmin(config);
    this.otpStore = new OtpStore(config.get<string>('JWT_SECRET') ?? '', redis);
    this.otpGuesses = new AttemptCounter(redis);
  }

  // Validate email format before sending to Supabase
  private validateEmail(email: string): boolean {
    const emailRegex =
      /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
    return emailRegex.test(email) && email.length <= 254;
  }

  // Validate password strength
  private validatePassword(password: string): {
    isValid: boolean;
    message?: string;
  } {
    if (!password || password.length < 8) {
      return {
        isValid: false,
        message: MSG.AUTH.PASSWORD_TOO_SHORT,
      };
    }
    return { isValid: true };
  }

  // Validate username
  private validateUsername(username: string): {
    isValid: boolean;
    message?: string;
  } {
    if (!username || username.length < 3) {
      return {
        isValid: false,
        message: MSG.AUTH.USERNAME_TOO_SHORT,
      };
    }
    if (username.length > 50) {
      return {
        isValid: false,
        message: MSG.AUTH.USERNAME_TOO_LONG,
      };
    }
    if (!/^[a-zA-Z0-9_]+$/.test(username)) {
      return {
        isValid: false,
        message: MSG.AUTH.USERNAME_INVALID,
      };
    }
    return { isValid: true };
  }

  // ──────────────────────────────────────────────────────────────
  // FIXED: STORE OTP (case-insensitive + type)
  // ──────────────────────────────────────────────────────────────
  private async storeOtp(
    email: string,
    otp: string,
    type: OtpType = 'signup',
  ): Promise<void> {
    const now = Date.now();
    await this.otpStore.set(email, {
      hash: this.otpStore.hash(email, otp),
      expires: now + 15 * 60 * 1000,
      attempts: 1,
      lastSent: now,
      type,
    });
  }

  // A sign-up code is used up when it matches.
  private async verifyStoredOtp(
    email: string,
    token: string,
  ): Promise<boolean> {
    return this.checkOtp(email, token, 'signup');
  }

  // 3 wrong codes, then a 5-minute wait. No daily cap: the key is an email anyone can type, so a
  // cap would let a stranger lock someone out of password reset for a day.
  private async checkOtp(
    key: string,
    token: string,
    type: OtpType,
    maxAttempts = this.MAX_OTP_ATTEMPTS,
  ): Promise<boolean> {
    key = key.toLowerCase();
    const now = Date.now();
    const stored = await this.otpStore.get(key, type);
    const live = !!stored && stored.expires >= now;
    const burstKey =
      type === 'login' ? `otp:burst:login:${key}` : `otp:burst:${key}`;
    // Only a real guess at a live code counts; it is counted before the check.
    if (live) {
      const tryNumber = await this.otpGuesses.bump(
        burstKey,
        this.OTP_COOLDOWN_MS,
      );
      if (tryNumber > maxAttempts) {
        const { msLeft } = await this.otpGuesses.count(burstKey);
        const minutes = Math.max(1, Math.ceil(msLeft / 60_000));
        throw new BadRequestException(
          `Too many attempts. Try again in ${minutes} minute(s).`,
        );
      }
    }

    // Taking the code removes it in the same step, so two requests can't both use it.
    const matches = live && (await this.otpStore.take(key, type, token));

    if (matches) {
      await this.otpGuesses.clear(burstKey);
      return true;
    }
    return false;
  }

  // ── EMAIL CODE SIGN-IN ─────────────────────────────────────────
  // The same reply whether or not the email has an account, so the route can't be used to find members.
  async sendLoginCode(dto: SendCodeDto) {
    const email = dto.email.toLowerCase();
    const reply = {
      message: 'If this email can sign in, a code is on its way.',
    };

    const sends = await this.otpGuesses.bump(
      `otp:send:login:${email}`,
      LOGIN_CODE_SEND_WINDOW_MS,
    );
    if (sends > LOGIN_CODE_MAX_SENDS) {
      const { msLeft } = await this.otpGuesses.count(`otp:send:login:${email}`);
      const minutes = Math.max(1, Math.ceil(msLeft / 60_000));
      throw new BadRequestException(
        `Too many codes. Try again in ${minutes} minute(s).`,
      );
    }

    // Counted for every request, so the number never says whether the email has an account.
    if (dto.eventSlug)
      trackServerEvent('event_otp_requested', null, { slug: dto.eventSlug });

    const { data: profile } = await this.admin
      .from('user_profiles')
      .select('username, is_suspended, is_deleted')
      .eq('email', email)
      .maybeSingle();
    // Suspended and deleted accounts get the same reply and no code.
    if (profile?.is_suspended || profile?.is_deleted) return reply;
    // The sign-in screen only serves existing accounts; the reply doesn't say which.
    if (!profile && dto.existingOnly) return reply;

    const now = Date.now();
    const code = newOtp();
    // The code is stored before the email goes out, so it always works once it arrives.
    const sending = this.otpStore
      .set(email, {
        hash: this.otpStore.hash(email, code),
        expires: now + LOGIN_CODE_TTL_MS,
        attempts: 0,
        lastSent: now,
        type: 'login',
      })
      .then(() =>
        this.emailService.sendSignInCodeEmail(
          email,
          code,
          profile?.username || 'there',
        ),
      );
    // On the sign-in screen nothing past the account lookup is awaited, so a known email
    // answers exactly like an unknown one.
    if (dto.existingOnly) {
      sending.catch((error) =>
        logger.error('Could not send a sign-in code', { error }),
      );
      return reply;
    }
    try {
      await sending;
    } catch (error) {
      logger.error('Could not send a sign-in code', { error });
      throw new InternalServerErrorException(
        "We couldn't send the email. Try again.",
      );
    }
    return reply;
  }

  // Caps over longer windows, which a new code doesn't reset, so codes can't be guessed over time.
  private async assertLoginCode(email: string, code: string): Promise<void> {
    for (const [key, windowMs, max] of [
      [`otp:hour:login:${email}`, 60 * 60 * 1000, LOGIN_CODE_TRIES_PER_HOUR],
      [`otp:day:login:${email}`, 24 * 60 * 60 * 1000, LOGIN_CODE_TRIES_PER_DAY],
    ] as const) {
      if ((await this.otpGuesses.bump(key, windowMs)) > max) {
        throw new BadRequestException('Too many attempts. Try again later.');
      }
    }
    const ok = await this.checkOtp(email, code, 'login', LOGIN_CODE_MAX_TRIES);
    if (!ok)
      throw new UnauthorizedException('That code is wrong or has expired.');
  }

  // ── ADMIN AREA LOCK ────────────────────────────────────────────
  // The admin area locks after the admin session timeout; the member sign-in carries on.
  private assertAdminRole(user: { role?: string }) {
    if (!isAdminRole(user?.role))
      throw new ForbiddenException(MSG.ADMIN.ACCESS_REQUIRED);
  }

  async getAdminSession(user: { role?: string; adminLocked?: boolean }) {
    this.assertAdminRole(user);
    return {
      locked: user.adminLocked === true,
      timeoutMinutes: await adminTimeoutMinutes(),
    };
  }

  async lockAdminSession(user: { userId: string; role?: string }) {
    this.assertAdminRole(user);
    await setAdminSession(user.userId, false);
    logger.info('Admin area locked', { userId: user.userId });
    return { locked: true };
  }

  // The code goes to the admin's own email, never to an address from the request.
  async sendAdminUnlockCode(user: {
    userId: string;
    email: string;
    role?: string;
  }) {
    this.assertAdminRole(user);
    return this.sendLoginCode({ email: user.email } as SendCodeDto);
  }

  async unlockAdminSession(
    user: { userId: string; email: string; role?: string },
    code: string,
  ) {
    this.assertAdminRole(user);
    await this.assertLoginCode(user.email.toLowerCase(), code);
    await setAdminSession(user.userId, true);
    logger.info('Admin area unlocked with an email code', {
      userId: user.userId,
    });
    return { locked: false };
  }

  // A right code signs the member in; a new email gets an account with no password.
  async verifyLoginCode(dto: VerifyCodeDto) {
    const email = dto.email.toLowerCase();
    await this.assertLoginCode(email, dto.code);

    let { data: user } = await this.admin
      .from('user_profiles')
      .select(
        'id, email, username, role, has_completed_onboarding, is_deactivated, is_suspended, is_deleted, password_hash, first_name_encrypted, email_confirmed_at',
      )
      .eq('email', email)
      .maybeSingle();

    // Someone may have signed up with this email and a password without ever proving it.
    // The real owner has now proved it, so that password stops working.
    let clearPassword = false;
    if (user && !user.email_confirmed_at && user.password_hash) {
      clearPassword = true;
      user.password_hash = null;
      logger.warn('Cleared an unconfirmed password on code sign-in', {
        userId: user.id,
      });
    }

    let created = false;
    if (!user) {
      if (dto.existingOnly) {
        throw new UnauthorizedException('That code is wrong or has expired.');
      }
      if (dto.termsAccepted !== true) {
        throw new BadRequestException(
          'Accept the terms to create your account',
        );
      }
      const userId = uuidv4();
      const made = await this.createProfile(
        userId,
        this.generateUsername(),
        email,
        undefined,
        undefined,
        'email',
        undefined,
        undefined,
        true,
      );
      ({ data: user } = await this.admin
        .from('user_profiles')
        .select(
          'id, email, username, role, has_completed_onboarding, is_deactivated, is_suspended, is_deleted, password_hash, first_name_encrypted',
        )
        .eq('email', email)
        .maybeSingle());
      if (!user) {
        logger.error('Code sign-in could not create an account', { made });
        throw new InternalServerErrorException(
          'Could not create your account. Try again.',
        );
      }
      created = true;
    }

    if (user.is_suspended)
      throw new UnauthorizedException(
        'Your account has been suspended. Please contact support for assistance.',
      );
    if (user.is_deleted)
      throw new UnauthorizedException(
        'This account has been deleted. Please contact support if you believe this is an error.',
      );

    const now = new Date().toISOString();
    const update: Record<string, unknown> = {
      email_confirmed_at: now,
      last_active_at: now,
      ...(clearPassword ? { password_hash: null } : {}),
    };
    // The name given at sign-in is kept, so onboarding doesn't ask again.
    if (!user.first_name_encrypted && dto.firstName) {
      update.first_name_encrypted = this.encryption.encrypt(dto.firstName);
      if (dto.lastName)
        update.last_name_encrypted = this.encryption.encrypt(dto.lastName);
    }
    await this.admin.from('user_profiles').update(update).eq('id', user.id);
    if (dto.eventSlug)
      trackServerEvent('event_otp_verified', user.id, {
        slug: dto.eventSlug,
        newAccount: created,
      });

    const role = user.role || 'user';
    let permissions: string[] | null | undefined;
    if (role === 'admin')
      permissions = await this.fetchAdminPermissions(user.id);
    else if (role === 'super_admin') permissions = null;

    return {
      ...this.generateTokens(user.id, email),
      created,
      user: {
        id: user.id,
        email,
        username: user.username,
        role,
        has_completed_onboarding: !!user.has_completed_onboarding,
        is_deactivated: !!user.is_deactivated,
        has_password: !!user.password_hash,
        ...(permissions !== undefined && { permissions }),
      },
    };
  }

  // The optional step after a code sign-in. Members who already have a password change it instead.
  async setPassword(userId: string, password: string) {
    const check = this.validatePassword(password);
    if (!check.isValid) throw new BadRequestException(check.message);
    const passwordHash = await bcrypt.hash(password, 12);
    const { data } = await this.admin
      .from('user_profiles')
      .update({
        password_hash: passwordHash,
        updated_at: new Date().toISOString(),
      })
      .eq('id', userId)
      .is('password_hash', null)
      .select('id');
    if (!data?.length)
      throw new ConflictException(
        'You already have a password. Use Change password instead.',
      );
    return { message: 'Password set. You can now sign in with it too.' };
  }

  // EMAIL + PASSWORD SIGNUP
  async signup(dto: SignupDto) {
    logger.info('Signup attempt', { username: dto.username });

    // Validate inputs
    if (!this.validateEmail(dto.email)) {
      logger.warn('Signup failed: Invalid email format', {});
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    }

    const usernameValidation = this.validateUsername(dto.username);
    if (!usernameValidation.isValid) {
      throw new BadRequestException(usernameValidation.message);
    }

    const passwordValidation = this.validatePassword(dto.password);
    if (!passwordValidation.isValid) {
      throw new BadRequestException(passwordValidation.message);
    }

    // Check if username already exists
    try {
      const { data: existing, error: checkError } = await this.admin
        .from('user_profiles')
        .select('id')
        .eq('username', dto.username)
        .single();

      if (checkError && checkError.code !== 'PGRST116') {
        logger.error('Database error during username check', {
          error: checkError,
        });
      }

      if (existing) {
        logger.warn('Signup failed: Username taken', {
          username: dto.username,
        });
        throw new ConflictException(
          'Username already taken. Please choose a different username.',
        );
      }
    } catch (error) {
      if (error instanceof ConflictException) {
        throw error;
      }
      logger.warn(
        'Username check had issues, but continuing with registration',
        { error },
      );
    }

    // Create user with bcrypt + direct SQL
    try {
      const emailLower = dto.email.toLowerCase();

      // Check if email already exists
      const { data: existingUser } = await this.admin
        .from('user_profiles')
        .select('id')
        .eq('email', emailLower)
        .maybeSingle();

      if (existingUser) {
        throw new ConflictException(
          'An account with this email already exists. Please try logging in instead.',
        );
      }

      // Hash password
      const passwordHash = await bcrypt.hash(dto.password, 12);
      const userId = uuidv4();

      // Create profile with auth fields
      const otp = this.generateOtp();
      await this.storeOtp(emailLower, otp, 'signup');

      let profileCreated = false;
      try {
        [profileCreated] = await Promise.all([
          this.createProfile(
            userId,
            dto.username,
            emailLower,
            dto.avatar,
            passwordHash,
            'email',
            undefined,
            undefined,
            dto.termsAccepted,
          ),
          this.emailService.sendOtpEmail(dto.email, otp, dto.username),
        ]);
      } catch (profileError) {
        logger.error('Profile creation or email sending failed', {
          userId,
          error:
            profileError instanceof Error
              ? profileError.message
              : String(profileError),
        });
      }

      if (!profileCreated) {
        logger.warn(
          'Profile creation failed during signup, will retry on OTP verify',
          { userId, username: dto.username },
        );
      }

      logger.info('Signup successful - OTP sent', {
        userId,
        username: dto.username,
        profileCreated,
      });

      return {
        message:
          'Registration successful! Please check your email for the verification code.',
        userId,
        email: emailLower,
        requiresOtpVerification: true,
        profileCreated,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ConflictException ||
        error instanceof InternalServerErrorException
      ) {
        throw error;
      }
      logger.error('Unexpected error during signup', {
        error,
      });
      throw new InternalServerErrorException(
        'Registration failed due to an unexpected error',
      );
    }
  }

  // EMAIL + PASSWORD LOGIN
  async login(dto: LoginDto) {
    logger.info('Login attempt', {});

    // Validate email format
    if (!this.validateEmail(dto.email)) {
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    }

    const passwordValidation = this.validatePassword(dto.password);
    if (!passwordValidation.isValid) {
      throw new BadRequestException(MSG.AUTH.INVALID_PASSWORD);
    }

    try {
      // Look up user by email
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select(
          'id, email, password_hash, auth_provider, username, role, has_completed_onboarding, is_deactivated, is_suspended, is_deleted',
        )
        .eq('email', dto.email.toLowerCase())
        .maybeSingle();

      if (!user || userError) {
        logger.warn('Login failed: user not found', { email: dto.email });
        throw new UnauthorizedException(
          'Invalid email or password. Please check your credentials and try again.',
        );
      }

      if (user.auth_provider === 'google' && !user.password_hash) {
        throw new UnauthorizedException(
          'This account uses Google sign-in. Please log in with Google.',
        );
      }

      if (!user.password_hash) {
        throw new UnauthorizedException(
          'Invalid email or password. Please check your credentials and try again.',
        );
      }

      // Verify password
      const passwordValid = await bcrypt.compare(
        dto.password,
        user.password_hash,
      );
      if (!passwordValid) {
        logger.warn('Login failed: invalid password', {});
        throw new UnauthorizedException(
          'Invalid email or password. Please check your credentials and try again.',
        );
      }

      // Check account status (all fields already in the single query above)
      if (user.is_suspended) {
        logger.warn('Login attempt for suspended account', { userId: user.id });
        throw new UnauthorizedException(
          'Your account has been suspended. Please contact support for assistance.',
        );
      }
      if (user.is_deleted) {
        logger.warn('Login attempt for deleted account', { userId: user.id });
        throw new UnauthorizedException(
          'This account has been deleted. Please contact support if you believe this is an error.',
        );
      }

      const hasCompletedOnboarding = !!user.has_completed_onboarding;
      const isDeactivated = !!user.is_deactivated;
      const userRole = user.role || 'user';
      const username = user.username || '';

      const tokens = this.generateTokens(user.id, user.email);

      // Update last_active_at on login
      await this.admin
        .from('user_profiles')
        .update({ last_active_at: new Date().toISOString() })
        .eq('id', user.id);

      let adminPermissions: string[] | null | undefined = undefined;
      if (userRole === 'admin') {
        adminPermissions = await this.fetchAdminPermissions(user.id);
      } else if (userRole === 'super_admin') {
        adminPermissions = null;
      }

      logger.info('Login successful', {
        userId: user.id,
        role: userRole,
        hasCompletedOnboarding,
      });

      return {
        ...tokens,
        user: {
          id: user.id,
          email: user.email,
          username,
          role: userRole,
          has_completed_onboarding: hasCompletedOnboarding,
          is_deactivated: isDeactivated,
          ...(adminPermissions !== undefined && {
            permissions: adminPermissions,
          }),
        },
      };
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof BadRequestException ||
        error instanceof InternalServerErrorException
      ) {
        throw error;
      }
      logger.error('Unexpected error during login', {
        error,
      });
      throw new InternalServerErrorException(
        'Login service temporarily unavailable',
      );
    }
  }

  // SOCIAL LOGIN (GOOGLE / FACEBOOK)
  async socialLogin(provider: 'google' | 'facebook', redirectUri?: string) {
    logger.info('Social login initiated', { provider });

    if (!['google', 'facebook'].includes(provider)) {
      throw new BadRequestException(MSG.AUTH.UNSUPPORTED_PROVIDER);
    }

    // Validate redirect_uri if provided (only allow our deep link scheme)
    if (redirectUri && !redirectUri.startsWith('affinityecho://')) {
      throw new BadRequestException(MSG.AUTH.INVALID_REDIRECT);
    }

    try {
      const backendUrl =
        this.config.get('BACKEND_URL') ||
        `http://localhost:${this.config.get('PORT') || 3000}`;
      const clientId = this.config.get('GOOGLE_CLIENT_ID');
      if (!clientId) {
        throw new InternalServerErrorException(MSG.AUTH.GOOGLE_NOT_CONFIGURED);
      }

      // Keep redirect_uri clean — Google must match it exactly against the registered URI.
      // Carry the mobile deep link via the `state` param instead.
      const callbackUrl = `${backendUrl}/api/v1/auth/google/callback`;

      // Build Google OAuth URL directly
      const googleAuthUrl = new URL(
        'https://accounts.google.com/o/oauth2/v2/auth',
      );
      googleAuthUrl.searchParams.set('client_id', clientId);
      googleAuthUrl.searchParams.set('redirect_uri', callbackUrl);
      googleAuthUrl.searchParams.set('response_type', 'code');
      googleAuthUrl.searchParams.set('scope', 'openid email profile');
      googleAuthUrl.searchParams.set('access_type', 'offline');
      googleAuthUrl.searchParams.set('prompt', 'consent');
      if (redirectUri) {
        googleAuthUrl.searchParams.set(
          'state',
          encodeURIComponent(redirectUri),
        );
      }

      const url = googleAuthUrl.toString();
      logger.info('Social login URL generated', { provider, url });
      return { url, provider };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof InternalServerErrorException
      ) {
        throw error;
      }
      logger.error('Unexpected error during social login', { error, provider });
      throw new InternalServerErrorException(
        'Social login service temporarily unavailable',
      );
    }
  }

  // APPLE SIGN-IN VERIFICATION
  async verifyAppleToken(
    idToken: string,
    appleUser?: {
      email?: string;
      fullName?: { givenName?: string; familyName?: string };
    },
  ) {
    logger.info('Verifying Apple Sign-In token');

    try {
      const jwt = await import('jsonwebtoken');

      // 1. Decode token header to get kid
      const decoded = jwt.default.decode(idToken, { complete: true });
      if (!decoded || typeof decoded === 'string') {
        throw new BadRequestException('Invalid Apple ID token');
      }

      const kid = decoded.header.kid;

      // 2. Fetch Apple's public keys (JWKS)
      const response = await fetch('https://appleid.apple.com/auth/keys');
      const jwks = await response.json();
      const appleKey = jwks.keys.find((k: any) => k.kid === kid);

      if (!appleKey) {
        throw new BadRequestException('Apple key not found for token');
      }

      // 3. Convert JWK to PEM
      const crypto = await import('crypto');
      const publicKey = crypto.createPublicKey({
        key: appleKey,
        format: 'jwk',
      });
      const pem = publicKey.export({ type: 'spki', format: 'pem' }) as string;

      // 4. Verify token — accept both production bundle ID and Expo Go dev ID
      const allowedAudiences: [string, ...string[]] = [
        this.config.get('APPLE_SERVICE_ID') || 'com.okestra.affinityecho',
        'host.exp.Exponent',
      ];
      const payload = jwt.default.verify(idToken, pem, {
        algorithms: ['RS256'],
        issuer: 'https://appleid.apple.com',
        audience: allowedAudiences,
      }) as any;

      const appleId = payload.sub;
      const email = (payload.email || appleUser?.email || '').toLowerCase();

      if (!appleId) {
        throw new BadRequestException('No user ID in Apple token');
      }

      // 5. Find or create user
      let { data: existingUser } = await this.admin
        .from('user_profiles')
        .select('id, email, apple_id, has_completed_onboarding, username')
        .eq('apple_id', appleId)
        .maybeSingle();

      if (!existingUser && email) {
        // Try by email
        const { data: emailUser } = await this.admin
          .from('user_profiles')
          .select('id, email, apple_id, has_completed_onboarding, username')
          .eq('email', email)
          .maybeSingle();

        if (emailUser) {
          // Link Apple account to existing email user
          await this.admin
            .from('user_profiles')
            .update({
              apple_id: appleId,
              auth_provider: 'apple',
              email_confirmed_at: new Date().toISOString(),
            })
            .eq('id', emailUser.id);
          existingUser = emailUser;
        }
      }

      if (!existingUser) {
        // New Apple signup
        const userId = uuidv4();
        const username = this.generateUsername();
        const avatar = AvatarGenerator.generate(userId).emoji;

        // Encrypt name if provided (first login only)
        let firstNameEncrypted: string | null = null;
        let lastNameEncrypted: string | null = null;
        if (appleUser?.fullName?.givenName) {
          firstNameEncrypted = this.encryption.encrypt(
            appleUser.fullName.givenName,
          );
        }
        if (appleUser?.fullName?.familyName) {
          lastNameEncrypted = this.encryption.encrypt(
            appleUser.fullName.familyName,
          );
        }

        const made = await this.createProfile(
          userId,
          username,
          email,
          avatar,
          undefined,
          'apple',
          undefined,
          appleId,
        );
        // Tokens for a profile that wasn't saved would be refused on every request.
        if (!made) {
          throw new BadRequestException('We could not create your account, please try again');
        }

        // Store encrypted name
        if (firstNameEncrypted || lastNameEncrypted) {
          await this.admin
            .from('user_profiles')
            .update({
              first_name_encrypted: firstNameEncrypted,
              last_name_encrypted: lastNameEncrypted,
              email_confirmed_at: new Date().toISOString(),
            })
            .eq('id', userId);
        } else {
          await this.admin
            .from('user_profiles')
            .update({ email_confirmed_at: new Date().toISOString() })
            .eq('id', userId);
        }

        existingUser = {
          id: userId,
          email,
          username,
          has_completed_onboarding: false,
        };
      }

      // 6. Update last_active_at on Apple login
      await this.admin
        .from('user_profiles')
        .update({ last_active_at: new Date().toISOString() })
        .eq('id', existingUser.id);

      // 7. Generate tokens
      const tokens = this.generateTokens(
        existingUser.id,
        existingUser.email || email,
      );

      logger.info('Apple Sign-In successful', { userId: existingUser.id });

      return {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        user: {
          id: existingUser.id,
          username: existingUser.username,
          email: existingUser.email || email,
          has_completed_onboarding:
            existingUser.has_completed_onboarding || false,
        },
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      logger.error('Apple Sign-In verification failed', { error });
      throw new BadRequestException('Apple Sign-In verification failed');
    }
  }

  // GOOGLE OAUTH CALLBACK
  async googleCallback(
    code: string,
    state?: string,
  ): Promise<{ redirectUrl: string }> {
    const frontendUrl = this.config.get('FRONTEND_URL');

    // Decode the mobile deep link from state param (set during socialLogin)
    let redirectUri: string | undefined;
    if (state) {
      try {
        const decoded = decodeURIComponent(state);
        if (decoded.startsWith('affinityecho://')) {
          redirectUri = decoded;
        }
      } catch {
        // invalid state — ignore
      }
    }

    if (!code) {
      const errorTarget = redirectUri || `${frontendUrl}/auth/callback`;
      return {
        redirectUrl: `${errorTarget}?error=${encodeURIComponent('Missing authorization code')}`,
      };
    }

    try {
      const { OAuth2Client } = await import('google-auth-library');
      const backendUrl =
        this.config.get('BACKEND_URL') ||
        `http://localhost:${this.config.get('PORT') || 3000}`;
      const callbackUrl = `${backendUrl}/api/v1/auth/google/callback`;

      const oauth2Client = new OAuth2Client(
        this.config.get('GOOGLE_CLIENT_ID'),
        this.config.get('GOOGLE_CLIENT_SECRET'),
        callbackUrl,
      );

      // Exchange code for tokens
      const { tokens: googleTokens } = await oauth2Client.getToken(code);
      const ticket = await oauth2Client.verifyIdToken({
        idToken: googleTokens.id_token!,
        audience: this.config.get('GOOGLE_CLIENT_ID'),
      });

      const payload = ticket.getPayload();
      if (!payload || !payload.email) {
        logger.error('Google OAuth: no email in token payload');
        return {
          redirectUrl: `${frontendUrl}/auth/callback?error=${encodeURIComponent('No email from Google')}`,
        };
      }

      const googleId = payload.sub;
      const email = payload.email.toLowerCase();

      // Check if user exists by google_id or email
      let { data: existingUser } = await this.admin
        .from('user_profiles')
        .select('id, email, google_id')
        .eq('google_id', googleId)
        .maybeSingle();

      if (!existingUser) {
        // Try by email
        const { data: emailUser } = await this.admin
          .from('user_profiles')
          .select('id, email, google_id')
          .eq('email', email)
          .maybeSingle();

        if (emailUser) {
          // Link Google account to existing email user
          await this.admin
            .from('user_profiles')
            .update({
              google_id: googleId,
              auth_provider: 'google',
              email_confirmed_at: new Date().toISOString(),
            })
            .eq('id', emailUser.id);
          existingUser = emailUser;
        }
      }

      if (!existingUser) {
        // New Google signup — create profile
        const userId = uuidv4();
        const username = this.generateUsername();
        const avatar = AvatarGenerator.generate(userId).emoji;

        const made = await this.createProfile(
          userId,
          username,
          email,
          avatar,
          undefined,
          'google',
          googleId,
        );
        // Tokens for a profile that wasn't saved would be refused on every request.
        if (!made) {
          throw new BadRequestException('We could not create your account, please try again');
        }

        // Confirm email automatically for Google users
        await this.admin
          .from('user_profiles')
          .update({ email_confirmed_at: new Date().toISOString() })
          .eq('id', userId);

        existingUser = { id: userId, email };
      }

      // Update last_active_at on Google login
      await this.admin
        .from('user_profiles')
        .update({ last_active_at: new Date().toISOString() })
        .eq('id', existingUser.id);

      // Generate app tokens
      const tokens = this.generateTokens(
        existingUser.id,
        existingUser.email || email,
      );

      const params = new URLSearchParams({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
      });

      const target = redirectUri || `${frontendUrl}/auth/callback`;
      logger.info('Google OAuth callback successful', {
        userId: existingUser.id,
        mobile: !!redirectUri,
      });
      return { redirectUrl: `${target}?${params.toString()}` };
    } catch (err) {
      logger.error('Google OAuth callback error', { error: err });
      const errorTarget = redirectUri || `${frontendUrl}/auth/callback`;
      return {
        redirectUrl: `${errorTarget}?error=${encodeURIComponent('Authentication failed')}`,
      };
    }
  }

  // ALTERNATIVE APPROACH - USE OTP FOR PASSWORD RESET
  async forgotPassword(dto: ForgotPasswordDto) {
    logger.info('Password reset requested', {});

    if (!this.validateEmail(dto.email)) {
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    }

    try {
      // OPTIMIZATION: Query user_profiles directly instead of listUsers()
      const { data: profile } = await this.admin
        .from('user_profiles')
        .select('id, username')
        .eq('email', dto.email)
        .single();

      if (!profile) {
        // For security, don't reveal whether email exists
        logger.info('Password reset requested for non-existent email', {});
        return {
          message:
            'If an account exists with this email, a password reset link has been sent. Please check your inbox and spam folder.',
        };
      }

      // Generate OTP for password reset
      const resetOtp = this.generateOtp();

      // Store OTP with password reset type
      await this.storeOtp(dto.email, resetOtp, 'password_reset');

      // OPTIMIZATION: Already have username from the query above
      const username = profile.username || 'User';

      // Send custom password reset OTP email
      await this.emailService.sendPasswordResetOtpEmail(
        dto.email,
        resetOtp,
        username,
      );

      logger.info('Password reset OTP sent successfully', {
        userId: profile.id,
      });

      return {
        message:
          'If an account exists with this email, a password reset code has been sent. Please check your inbox.',
        method: 'otp',
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      logger.error('Unexpected error during password reset request', {
        error,
      });
      throw new InternalServerErrorException(
        'Password reset service temporarily unavailable',
      );
    }
  }

  async resetPasswordWithOtp(dto: ResetPasswordWithOtpDto & { otp: string }) {
    logger.info('Password reset with OTP attempt', {
      hasOtp: !!dto.otp,
    });

    const passwordValidation = this.validatePassword(dto.password);
    if (!passwordValidation.isValid) {
      throw new BadRequestException(passwordValidation.message);
    }

    if (!dto.otp) {
      throw new BadRequestException(MSG.AUTH.OTP_REQUIRED);
    }

    try {
      // Verify OTP
      if (!(await this.checkOtp(dto.email, dto.otp, 'password_reset'))) {
        throw new BadRequestException(MSG.AUTH.INVALID_OTP);
      }

      // OPTIMIZATION: Get user by email from user_profiles (indexed query)
      const { data: profile } = await this.admin
        .from('user_profiles')
        .select('id, username')
        .eq('email', dto.email)
        .single();

      if (!profile) {
        throw new BadRequestException(MSG.AUTH.USER_NOT_FOUND);
      }

      // Update password hash directly
      const newHash = await bcrypt.hash(dto.password, 12);
      const { error } = await this.admin
        .from('user_profiles')
        .update({
          password_hash: newHash,
          updated_at: new Date().toISOString(),
        })
        .eq('id', profile.id);

      if (error) {
        logger.warn('Password reset failed', {
          userId: profile.id,
          error: error.message,
        });
        throw new BadRequestException(
          `Password reset failed: ${error.message}`,
        );
      }

      // OPTIMIZATION: Send confirmation email (already have username)
      try {
        const username = profile.username || 'User';
        await this.emailService.sendPasswordResetConfirmation(
          dto.email,
          username,
        );
      } catch (emailError) {
        logger.warn(
          'Password reset confirmation email failed, but password was reset',
          {
            userId: profile.id,
            error:
              emailError instanceof Error
                ? emailError.message
                : String(emailError),
          },
        );
      }

      logger.info('Password reset with OTP successful', {
        userId: profile.id,
      });
      return {
        message:
          'Password has been reset successfully. You can now log in with your new password.',
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      logger.error('Unexpected error during password reset with OTP', {
        error,
      });
      throw new InternalServerErrorException(
        'Password reset service temporarily unavailable',
      );
    }
  }

  // REFRESH TOKEN - UPDATED TO RETURN BOTH TOKENS
  async refresh(dto: RefreshTokenDto) {
    logger.info('Token refresh attempt');

    if (!dto.refreshToken) {
      throw new BadRequestException(MSG.AUTH.REFRESH_REQUIRED);
    }

    try {
      const payload = this.jwt.verify(dto.refreshToken, {
        secret: this.config.get('JWT_REFRESH_SECRET'),
      });

      // Verify the user still exists
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select('id, email, is_suspended, is_deleted')
        .eq('id', payload.sub)
        .maybeSingle();

      if (userError) {
        throw new ServiceUnavailableException(
          'Sign-in check is unavailable, please try again',
        );
      }
      if (!user || user.is_deleted) {
        logger.warn('User not found during token refresh', {
          error: userError?.message,
        });
        throw new UnauthorizedException(MSG.AUTH.ACCOUNT_NOT_EXISTS);
      }
      if (user.is_suspended) {
        throw new UnauthorizedException(MSG.AUTH.ACCOUNT_SUSPENDED);
      }

      const tokens = this.generateTokens(user.id, user.email, payload.sat ?? null);

      logger.info('Token refresh successful', { userId: payload.sub });
      return tokens;
    } catch (err) {
      if (err instanceof HttpException) throw err;
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Invalid refresh token', { error: message });

      if (message.includes('jwt expired')) {
        throw new UnauthorizedException(
          'Refresh token has expired. Please log in again.',
        );
      } else if (
        message.includes('jwt malformed') ||
        message.includes('invalid signature')
      ) {
        throw new UnauthorizedException(MSG.AUTH.INVALID_REFRESH);
      } else {
        throw new UnauthorizedException(
          'Token refresh failed. Please log in again.',
        );
      }
    }
  }

  // LOGOUT — stateless JWTs, nothing to invalidate server-side
  async logout(userId?: string) {
    logger.info('Logout successful', { userId });
    return {
      message: MSG.AUTH.LOGGED_OUT,
      timestamp: new Date().toISOString(),
    };
  }

  // SEND OTP (EMAIL)
  async sendOtp(dto: SendOtpDto) {
    logger.info('OTP send request', {});

    // Validate email format
    if (!this.validateEmail(dto.email)) {
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    }

    try {
      const emailLower = dto.email.toLowerCase();

      // Generate and store OTP
      const otp = this.generateOtp();
      await this.storeOtp(emailLower, otp, 'signup');

      // Get username for email
      const { data: profile } = await this.admin
        .from('user_profiles')
        .select('username')
        .eq('email', emailLower)
        .maybeSingle();

      await this.emailService.sendOtpEmail(
        dto.email,
        otp,
        profile?.username || 'User',
      );

      logger.info('OTP sent successfully', {});
      return {
        message:
          'One-time password has been sent to your email. Please check your inbox.',
      };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      logger.error('Unexpected error during OTP send', {
        error,
      });
      throw new InternalServerErrorException(
        'OTP service temporarily unavailable',
      );
    }
  }

  async resendOtp(dto: SendOtpDto) {
    logger.info('Resend OTP request', {});

    if (!this.validateEmail(dto.email)) {
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    }

    const email = dto.email.toLowerCase();
    const now = Date.now();

    const existing = await this.otpStore.get(email, 'signup');
    if (existing) {
      if (existing.attempts >= this.MAX_OTP_ATTEMPTS) {
        const timeLeft = this.OTP_COOLDOWN_MS - (now - existing.lastSent);
        if (timeLeft > 0) {
          const minutes = Math.ceil(timeLeft / 1000 / 60);
          throw new BadRequestException(
            `Too many attempts. Try again in ${minutes} minute(s).`,
          );
        }
        existing.attempts = 0;
      }
      if (now - existing.lastSent < 30_000) {
        throw new BadRequestException(MSG.AUTH.WAIT_RATE_LIMIT);
      }
    }

    // OPTIMIZATION: Query user_profiles directly instead of listUsers()
    const { data: profile } = await this.admin
      .from('user_profiles')
      .select('id, username')
      .eq('email', email)
      .single();

    // Check if user has already confirmed email
    let isEmailConfirmed = false;
    if (profile) {
      const { data: authData } = await this.admin
        .from('user_profiles')
        .select('email_confirmed_at')
        .eq('id', profile.id)
        .maybeSingle();
      isEmailConfirmed = !!authData?.email_confirmed_at;
    }

    // Allow resend if user exists and NOT confirmed OR has pending OTP
    if (isEmailConfirmed && !existing) {
      throw new BadRequestException(
        'Email is already verified. Please log in.',
      );
    }

    const otp = this.generateOtp();
    await this.otpStore.set(email, {
      hash: this.otpStore.hash(email, otp),
      expires: now + 15 * 60 * 1000,
      attempts: (existing?.attempts || 0) + 1,
      lastSent: now,
      type: 'signup',
    });

    // OPTIMIZATION: Already have username from query above
    const username = profile?.username || 'User';

    await this.emailService.sendOtpEmail(dto.email, otp, username);

    return {
      message: MSG.AUTH.OTP_SENT,
      attemptsRemaining:
        this.MAX_OTP_ATTEMPTS - ((existing?.attempts || 0) + 1),
    };
  }

  // ──────────────────────────────────────────────────────────────
  // VERIFY OTP — FINAL FIXED
  // ──────────────────────────────────────────────────────────────
  async verifyOtp(email: string, token: string) {
    logger.info('OTP verification attempt', {});

    if (!this.validateEmail(email))
      throw new BadRequestException(MSG.AUTH.INVALID_EMAIL);
    if (!token || token.length !== 6 || !/^\d+$/.test(token)) {
      throw new BadRequestException(MSG.AUTH.INVALID_OTP);
    }

    const emailLower = email.toLowerCase();

    const isValid = await this.verifyStoredOtp(emailLower, token);
    if (!isValid) {
      throw new UnauthorizedException(MSG.AUTH.INVALID_OTP);
    }

    // Try to find profile by email
    const { data: profile } = await this.admin
      .from('user_profiles')
      .select('id, username')
      .eq('email', emailLower)
      .single();

    // If profile not found by email, user doesn't exist
    if (!profile) {
      logger.warn('Profile not found by email during OTP verify', {});
      throw new UnauthorizedException(MSG.AUTH.USER_NOT_FOUND);
    }

    // Mark email as confirmed and update last_active_at
    await this.admin
      .from('user_profiles')
      .update({
        email_confirmed_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
      })
      .eq('id', profile.id);

    return this.generateTokens(profile.id, email);
  }

  // ONBOARDING METHODS - UPDATED TO NOT DECRYPT RACE/GENDER
  async completeOnboarding(
    userId: string,
    data: OnboardingDataDto,
  ): Promise<{ message: string; has_completed_onboarding: boolean }> {
    return await this.onboardingService.saveOnboardingData(userId, data);
  }

  async getOnboardingStatus(
    userId: string,
  ): Promise<{ hasCompletedOnboarding: boolean }> {
    return await this.onboardingService.getOnboardingStatus(userId);
  }
  // GET CURRENT USER
  async getCurrentUser(userId: string): Promise<UserProfileResponse> {
    logger.info('Fetching current user', { userId });

    try {
      const { data: profile, error } = await this.admin
        .from('user_profiles')
        .select(
          `
        id,
        username,
        email,
        first_name_encrypted,
        last_name_encrypted,
        avatar,
        bio,
        job_title,
        location,
        years_experience,
        skills,
        linkedin_url,
        privacy_level,
        is_willing_to_mentor,
        has_completed_onboarding,
        reputation_score,
        total_posts,
        total_comments,
        helpful_votes_received,
        mentorship_sessions_completed,
        successful_referrals,
        created_at,
        updated_at,
        last_active_at,
        company_type,
        race_encrypted,
        role,
        gender_encrypted,
        career_level_encrypted,
        company_encrypted,
        affinity_tags_encrypted,
        country_code,
        country_prompt_dismissed_at,
        is_student,
        school_encrypted,
        expected_grad_year,
        show_school
      `,
        )
        .eq('id', userId)
        .single();

      if (error || !profile) {
        logger.warn('User profile not found — must sign up first', { userId });
        throw new UnauthorizedException(
          'User profile not found. Please sign up first.',
        );
      }

      const userData = this.cleanUserData(profile);

      // Include permissions for admin users
      if (profile.role === 'admin') {
        userData.permissions = await this.fetchAdminPermissions(userId);
      } else if (profile.role === 'super_admin') {
        userData.permissions = null; // super_admin has all permissions implicitly
      }

      return userData;
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      logger.error('Failed to fetch user profile', { userId, error });
      throw new InternalServerErrorException(MSG.AUTH.PROFILE_UPDATE_FAILED);
    }
  }

  // UPDATE USER PROFILE
  async updateProfile(userId: string, updateData: any) {
    logger.info('Updating user profile', { userId });

    // Filter out undefined + prepare encrypted fields safely
    const allowedFields = {
      avatar: updateData.avatar,
      bio: updateData.bio,
      job_title: updateData.job_title,
      location: updateData.location,
      years_experience: updateData.years_experience,
      skills: updateData.skills,
      linkedin_url: updateData.linkedin_url,
      is_willing_to_mentor: updateData.is_willing_to_mentor,
      privacy_level: updateData.privacy_level,

      // Encrypted fields (sent already encrypted from frontend)
      company_encrypted: updateData.company_encrypted,
      career_level_encrypted: updateData.career_level_encrypted,
      race_encrypted: updateData.race_encrypted,
      gender_encrypted: updateData.gender_encrypted,
      affinity_tags_encrypted: updateData.affinity_tags_encrypted,
    };

    // Remove undefined values
    const cleanedUpdate = Object.fromEntries(
      Object.entries(allowedFields).filter(([_, v]) => v !== undefined),
    );

    if (Object.keys(cleanedUpdate).length === 0) {
      throw new BadRequestException(MSG.AUTH.NO_FIELDS_TO_UPDATE);
    }

    try {
      const { data, error } = await this.admin // ← CRITICAL: Use admin client!
        .from('user_profiles')
        .update({
          ...cleanedUpdate,
          updated_at: new Date().toISOString(),
          last_active_at: new Date().toISOString(),
        })
        .eq('id', userId)
        .select()
        .single();

      if (error) {
        logger.error('Profile update failed in DB', {
          userId,
          error: error.message,
        });
        throw new BadRequestException(MSG.AUTH.PROFILE_UPDATE_FAILED);
      }

      logger.info('Profile updated successfully', { userId });
      return {
        message: MSG.USER.PROFILE_UPDATED,
        profile: this.cleanUserData(data),
      };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      logger.error('Unexpected error during profile update', { userId, error });
      throw new InternalServerErrorException(MSG.AUTH.PROFILE_UPDATE_FAILED);
    }
  }

  // CHANGE PASSWORD
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
  ) {
    logger.info('Changing password', { userId });

    const passwordValidation = this.validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      throw new BadRequestException(passwordValidation.message);
    }

    try {
      // Get user from DB
      const { data: user, error: userError } = await this.admin
        .from('user_profiles')
        .select('id, email, password_hash')
        .eq('id', userId)
        .single();

      if (userError || !user) {
        throw new BadRequestException(MSG.AUTH.USER_NOT_FOUND);
      }

      if (!user.password_hash) {
        throw new BadRequestException(
          'Cannot change password for OAuth-only accounts. Use Google sign-in.',
        );
      }

      // Verify current password
      const isValid = await bcrypt.compare(currentPassword, user.password_hash);
      if (!isValid) {
        logger.warn('Current password verification failed', { userId });
        throw new BadRequestException(MSG.AUTH.PASSWORD_INCORRECT);
      }

      // Hash and update new password
      const newHash = await bcrypt.hash(newPassword, 12);
      const { error } = await this.admin
        .from('user_profiles')
        .update({
          password_hash: newHash,
          updated_at: new Date().toISOString(),
        })
        .eq('id', userId);

      if (error) {
        logger.warn('Password change failed', { userId, error: error.message });
        throw new BadRequestException(
          `Password change failed: ${error.message}`,
        );
      }

      logger.info('Password changed successfully', { userId });
      return { message: MSG.AUTH.PASSWORD_CHANGED };
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      logger.error('Unexpected error during password change', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new InternalServerErrorException(
        'Password change service temporarily unavailable',
      );
    }
  }

  // PRIVATE: FETCH ADMIN PERMISSIONS
  private async fetchAdminPermissions(userId: string): Promise<string[]> {
    try {
      const { data } = await this.admin
        .from('admin_permissions')
        .select('permissions')
        .eq('admin_id', userId)
        .maybeSingle();
      return data?.permissions ?? [];
    } catch {
      return [];
    }
  }

  // PRIVATE METHODS
  private generateOtp(): string {
    return newOtp();
  }

  // Safely decrypt a single encrypted field; returns null on any failure.
  private decryptField(value: string | null | undefined): string | null {
    if (!value) return null;
    try {
      return this.encryption.decrypt(value);
    } catch {
      return null;
    }
  }

  // Decrypt the JSON-encoded affinity tags array, tolerating legacy formats.
  private decryptAffinityTags(value: string | null | undefined): string[] {
    if (!value) return [];
    try {
      const decrypted = this.encryption.decrypt(value);
      const parsed = JSON.parse(decrypted);
      if (typeof parsed === 'string') return JSON.parse(parsed);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      try {
        const parsed = JSON.parse(value);
        if (typeof parsed === 'string') return JSON.parse(parsed);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
  }

  private cleanUserData(profile: any): UserProfileResponse {
    // Supabase returns `any` from .single(), so we cast safely
    const p = profile;

    return {
      id: p.id,
      username: p.username,
      email: p.email,
      first_name: p.first_name_encrypted
        ? (() => {
            try {
              return this.encryption.decrypt(p.first_name_encrypted);
            } catch {
              return null;
            }
          })()
        : null,
      last_name: p.last_name_encrypted
        ? (() => {
            try {
              return this.encryption.decrypt(p.last_name_encrypted);
            } catch {
              return null;
            }
          })()
        : null,
      avatar: p.avatar ?? null,
      bio: p.bio ?? null,
      job_title: p.job_title ?? null,
      location: p.location ?? null,
      years_experience: p.years_experience ?? null,
      skills: p.skills || [],
      linkedin_url: p.linkedin_url ?? null,
      privacy_level: p.privacy_level,
      role: p.role || 'user',
      is_willing_to_mentor: !!p.is_willing_to_mentor,
      has_completed_onboarding: !!p.has_completed_onboarding,
      reputation_score: p.reputation_score || 0,
      total_posts: p.total_posts || 0,
      total_comments: p.total_comments || 0,
      helpful_votes_received: p.helpful_votes_received || 0,
      mentorship_sessions_completed: p.mentorship_sessions_completed || 0,
      successful_referrals: p.successful_referrals || 0,
      created_at: p.created_at,
      updated_at: p.updated_at,
      last_active_at: p.last_active_at,

      company_type: p.company_type,
      country_code: p.country_code ?? null,
      country_prompt_dismissed_at: p.country_prompt_dismissed_at ?? null,
      is_student: !!p.is_student,
      expected_grad_year: p.expected_grad_year ?? null,
      show_school: !!p.show_school,
      race_encrypted: p.race_encrypted,
      gender_encrypted: p.gender_encrypted,
      career_level_encrypted: p.career_level_encrypted,
      company_encrypted: p.company_encrypted,
      affinity_tags_encrypted: p.affinity_tags_encrypted,

      basicProfile: {
        bio: p.bio ?? null,
        jobTitle: p.job_title ?? null,
        location: p.location ?? null,
        yearsExperience: p.years_experience ?? null,
        skills: p.skills || [],
        linkedinUrl: p.linkedin_url ?? null,
      },
      demographics: {
        race: this.decryptField(p.race_encrypted),
        gender: this.decryptField(p.gender_encrypted),
        careerLevel: this.decryptField(p.career_level_encrypted),
        company: this.decryptField(p.company_encrypted),
        affinityTags: this.decryptAffinityTags(p.affinity_tags_encrypted),
        ethnicities: splitEthnicities(this.decryptField(p.race_encrypted)),
        school: this.decryptField(p.school_encrypted),
      },
    };
  }

  // PRIVATE: CREATE PROFILE
  //
  private async createProfile(
    userId: string,
    username: string,
    email: string,
    avatar?: string,
    passwordHash?: string,
    authProvider: string = 'email',
    googleId?: string,
    appleId?: string,
    termsAccepted?: boolean,
  ): Promise<boolean> {
    logger.info('Creating user profile', { userId, username });

    const profileData: Record<string, any> = {
      id: userId,
      username,
      email,
      password_hash: passwordHash || null,
      auth_provider: authProvider,
      google_id: googleId || null,
      apple_id: appleId || null,
      avatar: avatar || AvatarGenerator.generate(userId).emoji,
      privacy_level: 'anonymous',
      has_completed_onboarding: false,
      is_willing_to_mentor: false,
      race_encrypted: null,
      gender_encrypted: null,
      career_level_encrypted: null,
      company_encrypted: null,
      affinity_tags_encrypted: null,
      terms_accepted: termsAccepted || false,
      terms_accepted_at: termsAccepted ? new Date().toISOString() : null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_active_at: new Date().toISOString(),
    };

    const { error } = await this.admin
      .from('user_profiles')
      .insert(profileData);

    if (error) {
      if (error.code === '23505') {
        logger.warn('Username already taken, generating new one', {
          userId,
          username,
        });
        const uniqueUsername = this.generateUniqueUsername(username);
        return this.createProfileWithUniqueUsername(
          userId,
          uniqueUsername,
          email,
          avatar,
          authProvider,
          googleId,
          appleId,
        );
      }

      logger.error('Failed to create profile', {
        userId,
        username,
        errorCode: error.code,
        errorMessage: error.message,
      });
      return false;
    }

    logger.info('Profile created successfully', { userId, username });
    return true;
  }

  private async createProfileWithUniqueUsername(
    userId: string,
    username: string,
    email: string,
    avatar?: string,
    authProvider: string = 'email',
    googleId?: string,
    appleId?: string,
  ): Promise<boolean> {
    const { error } = await this.admin.from('user_profiles').insert({
      id: userId,
      username,
      email,
      avatar: avatar || AvatarGenerator.generate(userId).emoji,
      auth_provider: authProvider,
      google_id: googleId || null,
      apple_id: appleId || null,
      privacy_level: 'anonymous',
      has_completed_onboarding: false,
      is_willing_to_mentor: false,
      race_encrypted: null,
      gender_encrypted: null,
      career_level_encrypted: null,
      company_encrypted: null,
      affinity_tags_encrypted: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_active_at: new Date().toISOString(),
    });

    if (error) {
      logger.error('Failed to create profile with unique username', {
        userId,
        username,
        error: error.message,
      });
      return false;
    }

    logger.info('Profile created with unique username', { userId, username });
    return true;
  }
  // Update ensureProfileExists to include email
  private async ensureProfileExists(
    userId: string,
    email: string,
  ): Promise<boolean> {
    logger.info('Ensuring profile exists', { userId });

    try {
      const { data: profile, error } = await this.admin
        .from('user_profiles')
        .select('id, username, email')
        .eq('id', userId)
        .single();

      if (error && error.code !== 'PGRST116') {
        logger.error('Profile check failed', {
          userId,
          error: error.message,
        });
      }

      if (!profile) {
        const username = this.generateUsername();
        const profileCreated = await this.createProfile(
          userId,
          username,
          email,
        );
        logger.info('Auto-created profile during login', {
          userId,
          username,
          profileCreated,
        });
        return profileCreated;
      } else {
        // Update email if it's missing in existing profile
        if (!profile.email) {
          await this.updateProfileEmail(userId, email);
        }
        logger.info('Profile already exists', {
          userId,
          username: profile.username,
        });
        return true;
      }
    } catch (error) {
      logger.error('Unexpected error during profile check', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  // Add method to update email for existing profiles
  private async updateProfileEmail(
    userId: string,
    email: string,
  ): Promise<void> {
    try {
      const { error } = await this.admin
        .from('user_profiles')
        .update({ email, updated_at: new Date().toISOString() })
        .eq('id', userId);

      if (error) {
        logger.error('Failed to update profile email', {
          userId,
          error: error.message,
        });
      } else {
        logger.info('Updated profile email', { userId });
      }
    } catch (error) {
      logger.error('Unexpected error updating profile email', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private generateUniqueUsername(baseUsername: string): string {
    const timestamp = Date.now().toString().slice(-6);
    const randomSuffix = Math.floor(Math.random() * 1000);
    return `${baseUsername}_${timestamp}${randomSuffix}`.slice(0, 50);
  }

  private generateUsername(): string {
    const adj = [
      'Brave',
      'Quiet',
      'Rising',
      'Future',
      'Bold',
      'Smart',
      'True',
      'Next',
    ];
    const noun = [
      'Leader',
      'Voice',
      'Pro',
      'Dev',
      'Builder',
      'King',
      'Queen',
      'Star',
    ];
    const num = Math.floor(Math.random() * 9999);
    const username = `${adj[Math.floor(Math.random() * adj.length)]}${noun[Math.floor(Math.random() * noun.length)]}${num}`;
    logger.info('Generated username', { username });
    return username;
  }

  // PRIVATE: GENERATE TOKENS
  // sat is when the member last really signed in; a refresh carries it over, so it doesn't reopen the admin area.
  private generateTokens(
    userId: string,
    email: string,
    sat: number | null = Math.floor(Date.now() / 1000),
  ) {
    const claims = sat ? { sub: userId, email, sat } : { sub: userId, email };
    try {
      // Calculate expires_in dynamically to avoid hard-coded values
      const accessTokenExpiresIn = '365d';
      // The web app renews this at most once a day on use, so members stay signed in while they keep visiting.
      const refreshTokenExpiresIn = '30d';

      const accessToken = this.jwt.sign(
        claims,
        {
          secret: this.config.get('JWT_SECRET'),
          expiresIn: accessTokenExpiresIn,
        },
      );

      const refreshToken = this.jwt.sign(
        claims,
        {
          secret: this.config.get('JWT_REFRESH_SECRET'),
          expiresIn: refreshTokenExpiresIn,
        },
      );

      // Convert '24h' to seconds (86400) for the response
      const expiresInSeconds = 24 * 60 * 60; // 86400

      logger.info('Tokens generated successfully', { userId });
      return {
        access_token: accessToken,
        refresh_token: refreshToken,
        token_type: 'Bearer',
        expires_in: expiresInSeconds,
        user: {
          id: userId,
          email: email,
        },
      };
    } catch (error) {
      logger.error('Token generation failed', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new InternalServerErrorException(
        'Authentication service temporarily unavailable',
      );
    }
  }
}
