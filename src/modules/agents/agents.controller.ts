import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import { AgentsConductorService } from './agents-conductor.service';
import { AgentQuotas, QUOTA_LIMITS } from './agents-settings';
import { AgentsNewsService } from './agents-news.service';
import { AgentsCriticService } from './agents-critic.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@ApiTags('Admin · Activity agents')
@Controller('admin/agents')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('access-token')
export class AgentsController {
  constructor(
    private readonly conductor: AgentsConductorService,
    private readonly news: AgentsNewsService,
    private readonly critic: AgentsCriticService,
  ) {}

  @Get('critic/audit')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'The quality critic audit: whether one is running and the last result' })
  criticAudit() {
    return this.critic.status;
  }

  @Post('critic/audit')
  @UseGuards(SuperAdminGuard)
  @ApiOperation({ summary: 'Check recent agent content with the critic; with apply, remove what fails (never threads real members replied to)' })
  startCriticAudit(@Body() body: { apply?: boolean; days?: number }) {
    if (body?.apply !== undefined && typeof body.apply !== 'boolean') throw new BadRequestException('apply must be true or false');
    const days = body?.days ?? 14;
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new BadRequestException('days must be a whole number from 1 to 30');
    // Hundreds of model calls: it runs in the background and the panel polls GET critic/audit.
    return { started: this.critic.startAudit(body?.apply === true, days) };
  }

  @Get('news')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: "The News agent's latest themes and whether it is reading the news right now" })
  async newsThemes() {
    const [themes, uses, influence] = await Promise.all([this.news.latest(), this.news.usesToday(), this.news.influence()]);
    return {
      running: this.news.isRunning,
      themeDate: themes[0]?.themeDate ?? null,
      // Actual share of new topics, Nooks and posts written around a theme, against the setting.
      influence,
      themes: themes.map((t) => ({ ...t, usedToday: uses.get(t.title) ?? 0 })),
    };
  }

  @Post('news/run')
  @UseGuards(SuperAdminGuard)
  @ApiOperation({ summary: 'Read the news and rebuild today’s themes now (takes about a minute)' })
  runNews() {
    // Reading 50 feeds and the model call take longer than a request should wait, so it runs in the
    // background and the panel polls GET news.
    return { started: this.news.refreshInBackground() };
  }

  @Post('run')
  @UseGuards(SuperAdminGuard)
  @ApiOperation({ summary: 'Run a small batch of agent activity now (optionally as a dry run)' })
  async run(@Body() body: { dryRun?: boolean; quotas?: Partial<AgentQuotas> }) {
    if (body?.dryRun !== undefined && typeof body.dryRun !== 'boolean')
      throw new BadRequestException('dryRun must be true or false');
    const quotas: Partial<AgentQuotas> = {};
    for (const [k, v] of Object.entries(body?.quotas ?? {})) {
      if (!(k in QUOTA_LIMITS) || typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 50)
        throw new BadRequestException(`quotas.${k} must be a whole number from 0 to 50`);
      quotas[k as keyof AgentQuotas] = v;
    }
    const runId = await this.conductor.runNow({ dryRun: body?.dryRun, quotas });
    return { runId };
  }

  @Get('runs')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Latest agent runs with what each agent did' })
  runs(@Query('limit') limit?: string) {
    return this.conductor.listRuns(limit ? Number(limit) || 10 : 10);
  }

  @Get('actions')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'What one run did' })
  actions(@Query('runId') runId: string, @Query('limit') limit?: string) {
    if (!runId || !UUID.test(runId)) throw new BadRequestException('runId is required');
    return this.conductor.listActions(runId, limit ? Number(limit) || 50 : 50);
  }
}
