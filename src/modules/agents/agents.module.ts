import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { SpacesModule } from '../spaces/spaces.module';
import { CompaniesModule } from '../companies/companies.module';
import { EncryptionModule } from '../encryption/encryption.module';
import { AGENTS_QUEUE } from './agents.constants';
import { AgentsLlmClient } from './agents-llm.client';
import { ApiActor } from './api-actor';
import { AgentsContextService } from './agents-context.service';
import { AgentsWorkersService } from './agents-workers.service';
import { AgentsOnboardingService } from './agents-onboarding.service';
import { AgentsConductorService } from './agents-conductor.service';
import { AgentsProcessor } from './agents.processor';
import { AgentsController } from './agents.controller';
import { AgentsCopywriterService } from './agents-copywriter.service';
import { AgentsNewsService } from './agents-news.service';
import { AgentsCriticService } from './agents-critic.service';

// Beta activity agents: an orchestrator (Conductor) and six workers (forum, nook, feed,
// conversation, engagement, onboarding) that act through the public API as the seeded test accounts.
// Off by default (system_settings 'agents').
@Module({
  imports: [ConfigModule, SpacesModule, CompaniesModule, EncryptionModule, BullModule.registerQueue({ name: AGENTS_QUEUE })],
  controllers: [AgentsController],
  providers: [
    AgentsLlmClient,
    ApiActor,
    AgentsContextService,
    AgentsWorkersService,
    AgentsOnboardingService,
    AgentsConductorService,
    AgentsProcessor,
    AgentsCopywriterService,
    AgentsNewsService,
    AgentsCriticService,
  ],
  exports: [AgentsCopywriterService],
})
export class AgentsModule {}
