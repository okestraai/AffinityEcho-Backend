import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SpacesService } from '../spaces/spaces.service';
import { viewerGeo } from './geo-match';
import { GEO_SECTIONS, geofenceSettings } from './geofence-settings';
import { bubblesFor } from './geo-content';

@ApiTags('Geo')
@Controller('geo')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('access-token')
export class GeoController {
  constructor(private readonly spaces: SpacesService) {}

  @Get('me')
  @ApiOperation({
    summary:
      'Where the server thinks you are, and which geofence bubble you are in for each section',
  })
  async me(@CurrentUser() user: any) {
    const viewer = await this.spaces.forUser(user.userId ?? user.sub);
    const geo = viewerGeo(viewer);
    const settings = await geofenceSettings();
    return {
      profile: geo.profile,
      ip: geo.ip,
      ip_enabled: settings.ip_enabled,
      // fenced: a rule covers the section; inside: the bubbles (regions or countries) you are in.
      // fenced with no bubble means you see everything except the listed places' content.
      sections: Object.fromEntries(
        GEO_SECTIONS.map((s) => [s, bubblesFor(geo, settings, s)]),
      ),
    };
  }
}
