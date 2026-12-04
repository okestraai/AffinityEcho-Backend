import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { getPool } from '../../database/pg-client';
import { DigestService } from './digest.service';
import { readDigestUnsubscribeToken } from './digest-token';

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{margin:0;font-family:'Segoe UI',system-ui,sans-serif;background:#f3f4f6;color:#374151}
main{max-width:440px;margin:12vh auto;background:#fff;border-radius:14px;padding:32px 28px;box-shadow:0 4px 14px rgba(0,0,0,.07);text-align:center}
h1{font-size:21px;color:#111827;margin:0 0 10px}p{font-size:15px;line-height:1.55;margin:0 0 20px}
button{background:#9333ea;color:#fff;border:0;border-radius:8px;padding:12px 26px;font-size:15px;font-weight:600;cursor:pointer}
a{color:#9333ea}</style></head><body><main>${body}</main></body></html>`;
}

@ApiTags('Email digest')
@Controller()
export class DigestController {
  constructor(
    private readonly digest: DigestService,
    private readonly config: ConfigService,
  ) {}

  private settingsUrl(): string {
    const app = (this.config.get<string>('FRONTEND_URL') || 'https://app.affinityecho.com').replace(/\/$/, '');
    return `${app}/dashboard/profile?tab=settings`;
  }

  private secret(): string {
    return this.config.get<string>('JWT_SECRET') || '';
  }

  // Opening the link only asks; link scanners in mail clients follow GETs and must not unsubscribe anyone.
  @Get('email/unsubscribe')
  @ApiOperation({ summary: 'Confirm page for turning off digest emails' })
  confirm(@Query('token') token: string, @Res() res: Response) {
    const valid = !!readDigestUnsubscribeToken(token, this.secret());
    res.type('html').send(
      valid
        ? page(
            'Unsubscribe',
            `<h1>Stop digest emails?</h1><p>You won't get the AffinityEcho daily digest any more. Other account emails, like sign-in codes, still arrive.</p>
<form method="post"><input type="hidden" name="token" value="${escape(token)}"><button type="submit">Unsubscribe</button></form>`,
          )
        : page(
            'Link not valid',
            `<h1>This link isn't valid</h1><p>You can turn digest emails off in your <a href="${this.settingsUrl()}">notification settings</a>.</p>`,
          ),
    );
  }

  // The button above, and one-click unsubscribe from mail clients (RFC 8058), both post here.
  @Post('email/unsubscribe')
  @HttpCode(200)
  @ApiOperation({ summary: 'Turn off digest emails from a signed link' })
  async unsubscribe(@Query('token') queryToken: string, @Res() res: Response) {
    const token = queryToken || (res.req as any)?.body?.token;
    const userId = readDigestUnsubscribeToken(token, this.secret());
    if (!userId) {
      res.status(400).type('html').send(
        page('Link not valid', `<h1>This link isn't valid</h1><p>Turn digest emails off in your <a href="${this.settingsUrl()}">notification settings</a>.</p>`),
      );
      return;
    }
    await this.digest.unsubscribe(userId);
    res.type('html').send(
      page(
        'Unsubscribed',
        `<h1>You're unsubscribed</h1><p>You won't get digest emails any more.</p><p>Changed your mind? <a href="${this.settingsUrl()}">Manage email settings</a></p>`,
      ),
    );
  }

  @Post('admin/digest/preview')
  @UseGuards(JwtAuthGuard, AdminGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Email the signed-in admin the digest they would get today' })
  async preview(
    @CurrentUser() user: { userId: string },
    @Query('period') period?: string,
  ) {
    if (period && period !== 'daily' && period !== 'weekly')
      throw new BadRequestException('period must be daily or weekly');
    const { rows } = await getPool().query(
      'SELECT id, email, username, first_name_encrypted FROM user_profiles WHERE id = $1',
      [user.userId],
    );
    if (!rows[0]?.email) throw new NotFoundException('No email on this account');
    const { subject, angle, source, items } = await this.digest.preview(rows[0], (period as 'daily' | 'weekly') || 'daily');
    return { sentTo: rows[0].email, subject, angle, source, items };
  }
}
