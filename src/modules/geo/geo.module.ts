import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { SpacesModule } from '../spaces/spaces.module';
import { GeoController } from './geo.controller';
import { GeoSectionInterceptor } from './geo-section.interceptor';
import { GeoSeenInterceptor } from './geo-seen.interceptor';

// Admin geofencing: section rules (system_settings 'geofence'), the viewer's location and
// the interceptors that enforce sections and remember each member's IP country.
@Module({
  imports: [ConfigModule, SpacesModule],
  controllers: [GeoController],
  providers: [
    { provide: APP_INTERCEPTOR, useClass: GeoSectionInterceptor },
    { provide: APP_INTERCEPTOR, useClass: GeoSeenInterceptor },
  ],
})
export class GeoModule {}
