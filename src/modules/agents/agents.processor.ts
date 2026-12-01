import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import logger from '../../common/utils/logger.util';
import { AGENTS_QUEUE, AgentJob } from './agents.constants';
import { agentsSettings } from './agents-settings';
import { AgentsConductorService } from './agents-conductor.service';
import { AgentsWorkersService, errorText } from './agents-workers.service';

// Runs agent jobs a few at a time. A job runs once: a failure is logged, never retried, so
// nothing is posted twice.
@Processor(AGENTS_QUEUE, { concurrency: 3 })
export class AgentsProcessor extends WorkerHost {
  constructor(
    private readonly workers: AgentsWorkersService,
    private readonly conductor: AgentsConductorService,
  ) {
    super();
  }

  async process(job: Job<AgentJob>) {
    const data = job.data;
    try {
      const settings = await agentsSettings();
      // The schedule stops as soon as agents are switched off; a stopped run does nothing more.
      if (!data.manual && !settings.enabled) return;
      if (!settings.agents[data.agent]) return;
      const status = await this.conductor.runStatus(data.runId);
      // A scheduled day closes at midnight UTC, but replies and reactions it lined up still happen.
      const followUp = !data.manual && status === 'done' && !!(data.target || data.engage);
      if (status !== 'running' && !followUp) return;
      await this.workers.run(data, settings);
    } catch (error) {
      logger.warn('Agent job failed', { agent: data.agent, error: errorText(error) });
      await this.workers.log(data, null, data.agent, { status: 'failed', error: errorText(error) });
      await this.conductor.checkBreaker(data.runId);
    } finally {
      await this.conductor.jobFinished(data.runId, data.manual).catch(() => undefined);
    }
  }
}
