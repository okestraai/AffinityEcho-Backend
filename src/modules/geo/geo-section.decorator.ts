import { SetMetadata } from '@nestjs/common';
import { GeoSectionName } from './geofence-settings';

export const GEO_SECTION_KEY = 'geo_section';

// Marks a controller (or route) as part of a section admins can geofence.
export const GeoSection = (section: GeoSectionName) =>
  SetMetadata(GEO_SECTION_KEY, section);
