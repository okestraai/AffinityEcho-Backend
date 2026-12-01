// The section interceptor: refuses geofenced sections, and costs nothing when no rule applies.
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { GeoSectionInterceptor } from '../../modules/geo/geo-section.interceptor';
import { geofenceSettings } from '../../modules/geo/geofence-settings';

jest.mock('../../modules/geo/geofence-settings', () => ({
  ...jest.requireActual('../../modules/geo/geofence-settings'),
  geofenceSettings: jest.fn(),
}));
jest.mock('../../common/geo/request-geo', () => ({
  ...jest.requireActual('../../common/geo/request-geo'),
  currentRequestGeo: () => ({ country: 'GB', region: 'EU' }),
}));

const nooksForAfrica = {
  ip_enabled: true,
  rules: [
    { id: 'r1', name: 'Africa', enabled: true, level: 'region', regions: ['AF'], countries: [], source: 'ip', sections: ['nooks'] },
  ],
};

function contextFor(section: string | undefined, user: any) {
  const reflector = { getAllAndOverride: jest.fn(() => section) } as unknown as Reflector;
  const context: any = {
    getType: () => 'http',
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  };
  return { reflector, context };
}

describe('GeoSectionInterceptor', () => {
  const spaces = { forUser: jest.fn() };
  const next = { handle: () => of('ok') };

  beforeEach(() => jest.clearAllMocks());

  it('lets requests through untouched when no rule covers the section', async () => {
    (geofenceSettings as jest.Mock).mockResolvedValue({ ip_enabled: false, rules: [] });
    const { reflector, context } = contextFor('nooks', { userId: 'u1' });
    const out = await lastValueFrom(new GeoSectionInterceptor(reflector, spaces as any).intercept(context, next));
    expect(out).toBe('ok');
    expect(spaces.forUser).not.toHaveBeenCalled();
  });

  it('refuses a member outside the rule with GEO_RESTRICTED', async () => {
    (geofenceSettings as jest.Mock).mockResolvedValue(nooksForAfrica);
    spaces.forUser.mockResolvedValue({ country: 'NG', isStaff: false, spaces: [] });
    const { reflector, context } = contextFor('nooks', { userId: 'u1' });
    await expect(
      lastValueFrom(new GeoSectionInterceptor(reflector, spaces as any).intercept(context, next)),
    ).rejects.toThrow(ForbiddenException);
  });

  it('lets staff through, and ignores routes outside any section', async () => {
    (geofenceSettings as jest.Mock).mockResolvedValue(nooksForAfrica);
    spaces.forUser.mockResolvedValue({ country: null, isStaff: true, spaces: [] });
    const staff = contextFor('nooks', { userId: 'admin' });
    expect(await lastValueFrom(new GeoSectionInterceptor(staff.reflector, spaces as any).intercept(staff.context, next))).toBe('ok');
    const plain = contextFor(undefined, { userId: 'u1' });
    expect(await lastValueFrom(new GeoSectionInterceptor(plain.reflector, spaces as any).intercept(plain.context, next))).toBe('ok');
  });
});
