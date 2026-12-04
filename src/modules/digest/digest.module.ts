import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FeedsModule } from '../feeds/feeds.module';
import { SpacesModule } from '../spaces/spaces.module';
import { EncryptionModule } from '../encryption/encryption.module';
import { AgentsModule } from '../agents/agents.module';
import { EmailService } from '../../common/utils/email/email.service';
import { DigestService } from './digest.service';
import { DigestController } from './digest.controller';

@Module({
  imports: [ConfigModule, FeedsModule, SpacesModule, EncryptionModule, AgentsModule],
  controllers: [DigestController],
  providers: [DigestService, EmailService],
  exports: [DigestService],
})
export class DigestModule {}
