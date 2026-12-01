import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { from, Observable, switchMap } from 'rxjs';
import { SpacesService, geoRestricted } from '../spaces/spaces.service';
import { sectionOpen, viewerGeo } from './geo-match';
import { GeoSectionName, geofenceSettings } from './geofence-settings';
import { GEO_SECTION_KEY } from './geo-section.decorator';

// Refuses requests to a geofenced section from members outside its rules (403 GEO_RESTRICTED).
// An interceptor, not a guard: it runs after the route's auth guard, so the member is known.
@Injectable()
export class GeoSectionInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly spaces: SpacesService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const section = this.reflector.getAllAndOverride<GeoSectionName | undefined>(
      GEO_SECTION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!section || context.getType() !== 'http') return next.handle();
    return from(this.check(context, section)).pipe(switchMap(() => next.handle()));
  }

  private async check(context: ExecutionContext, section: GeoSectionName) {
    const settings = await geofenceSettings();
    // Most of the time no rule covers the section: no profile lookup needed.
    if (!settings.rules.some((r) => r.enabled && r.sections.includes(section)))
      return;
    const req = context.switchToHttp().getRequest();
    const userId: string | undefined = req.user?.userId ?? req.user?.sub;
    const user = userId ? await this.spaces.forUser(userId) : null;
    if (!sectionOpen(viewerGeo(user), settings, section)) throw geoRestricted();
  }
}
