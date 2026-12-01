import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { SpacesModule } from '../spaces/spaces.module';
import { AGENTS_QUEUE } from './agents.constants';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor } from './api-actor';
import { AgentsContextService } from './agents-context.service';
import { AgentsWorkersService } from './agents-workers.service';
import { AgentsConductorService } from './agents-conductor.service';
import { AgentsProcessor } from './agents.processor';
import { AgentsController } from './agents.controller';

// Beta activity agents: an orchestrator (Conductor) and five workers (forum, nook, feed,
// conversation, engagement) that act through the public API as the seeded test accounts.
// Off by default (system_settings 'agents').
@Module({
  imports: [ConfigModule, SpacesModule, BullModule.registerQueue({ name: AGENTS_QUEUE })],
  controllers: [AgentsController],
  providers: [
    AgentsLlmClient,
    ApiActor,
    AgentsContextService,
    AgentsWorkersService,
    AgentsConductorService,
    AgentsProcessor,
  ],
})
export class AgentsModule {}
