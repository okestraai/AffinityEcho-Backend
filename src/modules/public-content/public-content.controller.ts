import { Controller, Get, Header, NotFoundException, Param, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { ConfigService } from '@nestjs/config';
import { PUBLIC_KINDS, PublicContentService, PublicKind } from './public-content.service';

const kindOf = (kind: string): PublicKind => {
  if (!(PUBLIC_KINDS as readonly string[]).includes(kind)) throw new NotFoundException('Not found');
  return kind as PublicKind;
};

// Shared links: one post, topic or Nook, readable without signing in. No guard on purpose;
// rate-limited per IP. Anything beyond reading needs a sign-in in the app.
@ApiTags('Public · Shared content')
@Controller('public/content')
export class PublicContentController {
  private readonly appOrigin: string;

  constructor(private readonly content: PublicContentService, config: ConfigService) {
    this.appOrigin = (config.get<string>('APP_PUBLIC_URL') ?? 'https://app.affinityecho.com').replace(/\/+$/, '');
  }

  @Get(':kind/:id')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('X-Robots-Tag', 'noindex, nofollow')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'A shared Global post, topic or Nook with its replies, for visitors who are not signed in' })
  view(@Param('kind') kind: string, @Param('id') id: string) {
    return this.content.view(kindOf(kind), id);
  }

  @Get(':kind/:id/preview')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @ApiOperation({ summary: 'Link-preview HTML (Open Graph) for a shared item; never indexed' })
  async preview(@Param('kind') kind: string, @Param('id') id: string, @Res() res: Response) {
    const html = await this.content.previewHtml(kindOf(kind), id, this.appOrigin);
    res
      .status(200)
      .set({
        'Content-Type': 'text/html; charset=utf-8',
        'X-Robots-Tag': 'noindex, nofollow',
        // Depends on moderation and the visitor's country, so no shared cache may keep it.
        'Cache-Control': 'no-store',
      })
      .send(html);
  }
}
