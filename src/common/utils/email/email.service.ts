import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import * as ejs from 'ejs';
import * as path from 'path';
import logger from '../logger.util';

@Injectable()
export class EmailService {
  private transporter!: nodemailer.Transporter;
  private isConnected = false;
  private isInitializing = false;

  constructor(private config: ConfigService) {
    this.initializeTransporter().catch((error) => {
      logger.error('Failed to initialize EmailService:', error);
    });
  }

  private async initializeTransporter() {
    if (this.isInitializing) return;

    this.isInitializing = true;

    try {
      const host = this.config.get('SMTP_HOST');
      const port = this.config.get('SMTP_PORT');
      const user = this.config.get('SMTP_USER');
      const pass = this.config.get('SMTP_PASS');
      const fromEmail = this.config.get('FROM_EMAIL');

      // Validate configuration
      if (!host || !port || !user || !pass || !fromEmail) {
        throw new Error('Email service configuration is incomplete');
      }

      await this.setupTransporter(host, port, user, pass);
    } finally {
      this.isInitializing = false;
    }
  }

  private async setupTransporter(
    host: string,
    port: string | number,
    user: string,
    pass: string,
  ) {
    const config = {
      host,
      port: Number(port),
      secure: Number(port) === 465,
      requireTLS: Number(port) !== 465,
      connectionTimeout: 10000,
      socketTimeout: 10000,
      greetingTimeout: 10000,
      auth: {
        user: user.trim(),
        pass: pass.trim(),
      },
      tls: {
        rejectUnauthorized: false,
      },
    };

    try {
      this.transporter = nodemailer.createTransport(config);
      await this.transporter.verify();
      this.isConnected = true;
      logger.info('SMTP connection successful');
    } catch (error: any) {
      logger.error('SMTP connection failed:', error.message);

      this.transporter = nodemailer.createTransport(config);
      this.isConnected = false;
      throw error;
    }
  }

  private async renderTemplate(
    templateName: string,
    data: any,
  ): Promise<string> {
    try {
      // Try src/ first (dev), then templates/ (production Docker)
      const devPath = path.resolve(
        process.cwd(),
        'src',
        'common',
        'templates',
        'emails',
        `${templateName}.ejs`,
      );
      const prodPath = path.resolve(
        process.cwd(),
        'templates',
        'emails',
        `${templateName}.ejs`,
      );
      const fs = await import('fs');
      const templatePath = fs.existsSync(devPath) ? devPath : prodPath;

      return await ejs.renderFile(templatePath, data);
    } catch (error: any) {
      logger.error(`Template render failed: ${templateName}`, error);
      // Fallback HTML
      return `
        <html>
          <body>
            <h2>${data.subject || 'Notification'}</h2>
            <p>Hello ${data.username || 'User'},</p>
            ${data.otp ? `<p>Your verification code: <strong>${data.otp}</strong></p>` : ''}
            <p>If you didn't request this, please ignore this email.</p>
          </body>
        </html>
      `;
    }
  }

  async sendEmail(
    to: string,
    subject: string,
    template: string,
    data: any,
    attachments?: { filename: string; content: string | Buffer; contentType?: string; cid?: string }[],
    headers?: Record<string, string>,
  ) {
    // Ensure connection
    if (!this.isConnected) {
      try {
        await this.transporter.verify();
        this.isConnected = true;
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Email service not available: ${message}`);
      }
    }

    try {
      const html = await this.renderTemplate(template, data);

      const mailOptions = {
        from: `"AffinityEcho" <${this.config.get('FROM_EMAIL') || 'noreply@affinityecho.com'}>`,
        to,
        subject,
        html,
        ...(attachments?.length ? { attachments } : {}),
        ...(headers ? { headers } : {}),
      };

      const result = await this.transporter.sendMail(mailOptions);

      logger.info(`Email sent successfully to ${to}`);
      return result;
    } catch (error: any) {
      logger.error('Email send failed:', {
        to,
        subject,
        error: error.message,
      });
      throw error;
    }
  }

  async sendOtpEmail(email: string, otp: string, username: string) {
    return this.sendEmail(email, 'Verify Your Account - AffinityEcho', 'otp', {
      username,
      otp,
      supportEmail: this.config.get('SUPPORT_EMAIL'),
    });
  }

  async sendSignInCodeEmail(email: string, otp: string, username: string) {
    return this.sendEmail(
      email,
      'Your sign-in code - Affinity Echo',
      'sign-in-code',
      { username, otp, supportEmail: this.config.get('SUPPORT_EMAIL') },
    );
  }

  async sendPasswordResetEmail(email: string, token: string, username: string) {
    const resetUrl = `${this.config.get('FRONTEND_URL')}/reset-password?token=${token}`;

    return this.sendEmail(
      email,
      'Reset Your Password - AffinityEcho',
      'reset-password',
      {
        username,
        resetUrl,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendWelcomeEmail(email: string, username: string) {
    return this.sendEmail(email, 'Welcome to AffinityEcho!', 'welcome', {
      username,
      loginUrl: `${this.config.get('FRONTEND_URL')}/login`,
      supportEmail: this.config.get('SUPPORT_EMAIL'),
    });
  }

  async sendPasswordResetOtpEmail(
    email: string,
    otp: string,
    username: string,
  ) {
    return this.sendEmail(
      email,
      'Reset Your Password - AffinityEcho',
      'password-reset-otp',
      {
        username,
        otp,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendPasswordResetConfirmation(email: string, username: string) {
    return this.sendEmail(
      email,
      'Password Reset Successful - AffinityEcho',
      'password-reset-confirmation',
      {
        username,
        loginUrl: `${this.config.get('FRONTEND_URL')}/login`,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendConnectionRequestEmail(
    email: string,
    username: string,
    referralId: string,
  ) {
    const viewUrl = `${this.config.get('FRONTEND_URL')}/referrals/${referralId}`;

    return this.sendEmail(
      email,
      'New Connection Request - AffinityEcho',
      'connection-request',
      {
        username,
        viewUrl,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendConnectionAcceptedEmail(
    email: string,
    username: string,
    referralId: string,
  ) {
    const viewUrl = `${this.config.get('FRONTEND_URL')}/referrals/${referralId}`;

    return this.sendEmail(
      email,
      'Connection Accepted - AffinityEcho',
      'connection-accepted',
      {
        username,
        viewUrl,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendIdentityRevealRequestEmail(
    email: string,
    username: string,
    connectionId: string,
  ) {
    const viewUrl = `${this.config.get('FRONTEND_URL')}/connections/${connectionId}`;

    return this.sendEmail(
      email,
      'Identity Reveal Request - AffinityEcho',
      'identity-reveal-request',
      {
        username,
        viewUrl,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendIdentityRevealAcceptedEmail(
    email: string,
    username: string,
    connectionId: string,
  ) {
    const viewUrl = `${this.config.get('FRONTEND_URL')}/connections/${connectionId}`;

    return this.sendEmail(
      email,
      'Identity Revealed - AffinityEcho',
      'identity-reveal-accepted',
      {
        username,
        viewUrl,
        supportEmail: this.config.get('SUPPORT_EMAIL'),
      },
    );
  }

  async sendCompanyVerificationEmail(
    email: string,
    username: string,
    company: string,
    code: string,
  ) {
    // The person types this code into their profile; the email has no link to open.
    return this.sendEmail(
      email,
      'Verify Your Company Email - AffinityEcho',
      'company-verification',
      {
        username,
        company,
        code,
        supportEmail:
          this.config.get('SUPPORT_EMAIL') || 'support@affinityecho.com',
      },
    );
  }

  // The digest carries one-click unsubscribe headers (RFC 8058) as bulk mail should.
  async sendDigestEmail(
    email: string,
    subject: string,
    data: Record<string, unknown> & { unsubscribeUrl: string },
  ) {
    return this.sendEmail(email, subject, 'digest', data, undefined, {
      'List-Unsubscribe': `<${data.unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
  }

  async sendContentHiddenEmail(
    email: string,
    username: string,
    contentType: string,
    contentPreview: string | null,
    reason: string,
  ) {
    const frontendUrl =
      this.config.get('FRONTEND_URL') || 'https://affinityecho.com';

    return this.sendEmail(
      email,
      'Your Content Is Under Review - AffinityEcho',
      'content-hidden',
      {
        username,
        contentType,
        contentPreview,
        reason,
        appealUrl: `${frontendUrl}/settings/moderation`,
        supportEmail:
          this.config.get('SUPPORT_EMAIL') || 'support@affinityecho.com',
      },
    );
  }

  async sendContentRestoredEmail(
    email: string,
    username: string,
    contentType: string,
  ) {
    const frontendUrl =
      this.config.get('FRONTEND_URL') || 'https://affinityecho.com';

    return this.sendEmail(
      email,
      'Your Content Has Been Restored - AffinityEcho',
      'content-restored',
      {
        username,
        contentType,
        dashboardUrl: frontendUrl,
        supportEmail:
          this.config.get('SUPPORT_EMAIL') || 'support@affinityecho.com',
      },
    );
  }

  async sendContentRemovedEmail(
    email: string,
    username: string,
    contentType: string,
    reason: string,
  ) {
    const frontendUrl =
      this.config.get('FRONTEND_URL') || 'https://affinityecho.com';

    return this.sendEmail(
      email,
      'Content Removed - AffinityEcho',
      'content-removed',
      {
        username,
        contentType,
        reason,
        appealUrl: `${frontendUrl}/settings/moderation`,
        supportEmail:
          this.config.get('SUPPORT_EMAIL') || 'support@affinityecho.com',
      },
    );
  }

  async sendSafetyResourcesEmail(
    email: string,
    username: string,
    countryCode?: string | null,
  ) {
    return this.sendEmail(
      email,
      'We Care About You - AffinityEcho',
      'safety-resources',
      {
        username,
        isUS: (countryCode ?? '').toUpperCase() === 'US',
        supportEmail:
          this.config.get('SUPPORT_EMAIL') || 'support@affinityecho.com',
      },
    );
  }
}
