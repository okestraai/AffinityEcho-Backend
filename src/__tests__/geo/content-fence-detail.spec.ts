// Opening content from outside the member's geofence bubble: 404, like content that doesn't exist.
import { NotFoundException } from '@nestjs/common';
import { SpacesService } from '../../modules/spaces/spaces.service';
import { supabaseAdmin } from '../../database/supabase.client';
import { geofenceSettings } from '../../modules/geo/geofence-settings';
import {
  createMockSupabaseClient,
  createMockQueryChain,
  createMockConfigService,
} from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({
  supabaseAdmin: jest.fn(),
  supabaseClient: jest.fn(),
}));
jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../modules/geo/geofence-settings', () => ({
  ...jest.requireActual('../../modules/geo/geofence-settings'),
  geofenceSettings: jest.fn(),
}));

describe('content geofence on detail views', () => {
  let client: any;
  const build = () =>
    new SpacesService(
      createMockConfigService({ SHELL_ACCESS_ENFORCE: 'false' }) as any,
      { decrypt: (t: string) => t } as any,
    );
  const forumsAfrica = {
    ip_enabled: false,
    rules: [
      { id: 'r1', name: 'Africa', enabled: true, level: 'region', regions: ['AF'], countries: [], source: 'profile', sections: ['global_forums', 'feed_posts'] },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    client = createMockSupabaseClient().client;
    (supabaseAdmin as jest.Mock).mockReturnValue(client);
    (geofenceSettings as jest.Mock).mockResolvedValue(forumsAfrica);
  });

  const topic = (origin: string, extra: Record<string, unknown> = {}) =>
    createMockQueryChain({
      data: { id: 't1', user_id: 'author', scope: 'global', company_name: null, forum_id: 'f1', origin_profile_country: origin, origin_ip_country: null, ...extra },
      error: null,
    });
  const member = (country: string) =>
    createMockQueryChain({ data: { role: 'user', country_code: country }, error: null });
  const openForum = createMockQueryChain({ data: { allowed_countries: [] }, error: null });

  it('404s a Global topic posted outside the member\'s bubble', async () => {
    client.from.mockReturnValueOnce(topic('GB')).mockReturnValueOnce(member('NG')).mockReturnValueOnce(openForum);
    await expect(build().assertTopic('u1', 't1', 'test')).rejects.toThrow(NotFoundException);
  });

  it('opens a Global topic from inside the bubble', async () => {
    client.from.mockReturnValueOnce(topic('KE')).mockReturnValueOnce(member('NG')).mockReturnValueOnce(openForum);
    await expect(build().assertTopic('u1', 't1', 'test')).resolves.toBeUndefined();
  });

  it('never fences space topics or the author\'s own topic', async () => {
    client.from.mockReturnValueOnce(topic('GB', { scope: 'local' })).mockReturnValueOnce(member('NG')).mockReturnValueOnce(openForum);
    await expect(build().assertTopic('u1', 't1', 'test')).resolves.toBeUndefined();
    client.from.mockReturnValueOnce(topic('GB', { user_id: 'u1' })).mockReturnValueOnce(member('NG')).mockReturnValueOnce(openForum);
    await expect(build().assertTopic('u1', 't1', 'test')).resolves.toBeUndefined();
  });

  it('404s a public post from outside the bubble but not a company post', async () => {
    client.from
      .mockReturnValueOnce(createMockQueryChain({ data: { user_id: 'author', visibility: 'global', company_name: null, origin_profile_country: 'US' }, error: null }))
      .mockReturnValueOnce(member('NG'));
    await expect(build().assertContent('u1', 'post', 'p1', 'test')).rejects.toThrow(NotFoundException);
    client.from
      .mockReturnValueOnce(createMockQueryChain({ data: { user_id: 'author', visibility: 'company', company_name: 'Acme', origin_profile_country: 'US' }, error: null }))
      .mockReturnValueOnce(createMockQueryChain({ data: { role: 'user', country_code: 'NG', company_encrypted: 'Acme', company_type: 'static' }, error: null }));
    await expect(build().assertContent('u1', 'post', 'p2', 'test')).resolves.toBeUndefined();
  });

  it('lets staff open anything', async () => {
    client.from
      .mockReturnValueOnce(topic('GB'))
      .mockReturnValueOnce(createMockQueryChain({ data: { role: 'admin', country_code: 'NG' }, error: null }));
    await expect(build().assertTopic('admin', 't1', 'test')).resolves.toBeUndefined();
  });
});
