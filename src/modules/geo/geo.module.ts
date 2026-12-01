import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SpacesModule } from '../spaces/spaces.module';
import { GeoController } from './geo.controller';
import { GeoSeenInterceptor } from './geo-seen.interceptor';

// Admin content geofencing: rules live in system_settings 'geofence' (geofence-settings.ts), the
// fence is built in geo-content.ts and applied where content is listed or opened. This module
// serves /geo/me and remembers each member's IP country.
@Module({
  imports: [ConfigModule, SpacesModule],
  controllers: [GeoController],
  providers: [{ provide: APP_INTERCEPTOR, useClass: GeoSeenInterceptor }],
})
export class GeoModule {}
