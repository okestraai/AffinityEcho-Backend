import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { SpacesModule } from '../spaces/spaces.module';
import { PublicContentController } from './public-content.controller';
import { PublicContentService } from './public-content.service';

@Module({
  imports: [ConfigModule, SpacesModule],
  controllers: [PublicContentController],
  providers: [PublicContentService],
})
export class PublicContentModule {}
