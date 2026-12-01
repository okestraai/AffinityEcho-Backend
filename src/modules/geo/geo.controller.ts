import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SpacesService } from '../spaces/spaces.service';
import { sectionsFor, viewerGeo } from './geo-match';
import { geofenceSettings } from './geofence-settings';

@ApiTags('Geo')
@Controller('geo')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('access-token')
export class GeoController {
  constructor(private readonly spaces: SpacesService) {}

  @Get('me')
  @ApiOperation({
    summary: "Where the server thinks you are, and which sections are open to you",
  })
  async me(@CurrentUser() user: any) {
    const viewer = await this.spaces.forUser(user.userId ?? user.sub);
    const geo = viewerGeo(viewer);
    const settings = await geofenceSettings();
    return {
      profile: geo.profile,
      ip: geo.ip,
      ip_enabled: settings.ip_enabled,
      sections: sectionsFor(geo, settings),
    };
  }
}
