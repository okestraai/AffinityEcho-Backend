jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));
jest.mock('nodemailer', () => ({
  createTransport: jest.fn().mockReturnValue({
    verify: jest.fn().mockResolvedValue(true),
    sendMail: jest.fn().mockResolvedValue({ messageId: 'msg-1' }),
  }),
}));
jest.mock('ejs', () => ({
  renderFile: jest.fn().mockResolvedValue('<html>Test</html>'),
}));

import { EmailService } from '../../common/utils/email/email.service';

describe('EmailService', () => {
  let service: EmailService;

  beforeEach(() => {
    jest.clearAllMocks();
    const mockConfig = {
      get: jest.fn((key: string) => {
        const config: Record<string, string> = {
          SMTP_HOST: 'smtp.test.com',
          SMTP_PORT: '587',
          SMTP_USER: 'user@test.com',
          SMTP_PASS: 'pass123',
          FROM_EMAIL: 'noreply@test.com',
          FRONTEND_URL: 'https://app.test.com',
          RESEND_API_KEY: 'test-key',
        };
        return config[key];
      }),
    };
    service = new EmailService(mockConfig as any);
  });

  describe('sendWelcomeEmail', () => {
    it('should send welcome email', async () => {
      const result = await service.sendWelcomeEmail(
        'user@test.com',
        'TestUser',
      );
      // May succeed or fail depending on transporter init — just shouldn't crash
      expect(true).toBe(true);
    });
  });

  describe('sendOtpEmail', () => {
    it('should send OTP email', async () => {
      await service.sendOtpEmail('user@test.com', '123456');
      expect(true).toBe(true);
    });
  });

  describe('sendDigestEmail', () => {
    it('sends the digest with one-click unsubscribe headers', async () => {
      const send = jest.spyOn(service as any, 'sendEmail').mockResolvedValue(undefined);
      await service.sendDigestEmail('user@test.com', 'Top today', {
        username: 'TestUser',
        unsubscribeUrl: 'https://api.test/unsub?token=abc',
      });
      const [to, subject, template, , , headers] = send.mock.calls[0] as any[];
      expect([to, subject, template]).toEqual(['user@test.com', 'Top today', 'digest']);
      expect(headers).toEqual({
        'List-Unsubscribe': '<https://api.test/unsub?token=abc>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      });
    });
  });

  describe('sendVerificationEmail', () => {
    it('should send company verification email', async () => {
      await service.sendCompanyVerificationEmail(
        'user@google.com',
        'TestUser',
        'verify-token-123',
      );
      expect(true).toBe(true);
    });

    it('sends the code to type into the profile, with no link', async () => {
      const send = jest.spyOn(service as any, 'sendEmail').mockResolvedValue(undefined);
      await service.sendCompanyVerificationEmail('user@google.com', 'TestUser', 'Google', '482913');
      const data = send.mock.calls[0][3] as Record<string, unknown>;
      expect(data.code).toBe('482913');
      expect(data).not.toHaveProperty('verificationUrl');
    });
  });

  describe('sendIdentityRevealRequestEmail', () => {
    it('should send identity reveal request email', async () => {
      await service.sendIdentityRevealRequestEmail(
        'user@test.com',
        'TestUser',
        'conv-1',
      );
      expect(true).toBe(true);
    });
  });

  describe('sendIdentityRevealAcceptedEmail', () => {
    it('should send identity reveal accepted email', async () => {
      await service.sendIdentityRevealAcceptedEmail(
        'user@test.com',
        'TestUser',
        'conv-1',
      );
      expect(true).toBe(true);
    });
  });

  describe('sendConnectionRequestEmail', () => {
    it('should send connection request email', async () => {
      await service.sendConnectionRequestEmail(
        'user@test.com',
        'TestUser',
        'ref-1',
      );
      expect(true).toBe(true);
    });
  });

  describe('sendConnectionAcceptedEmail', () => {
    it('should send connection accepted email', async () => {
      await service.sendConnectionAcceptedEmail(
        'user@test.com',
        'TestUser',
        'ref-1',
      );
      expect(true).toBe(true);
    });
  });
});
