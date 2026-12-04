jest.mock('../../database/supabase.client', () => ({
  supabaseAdmin: jest.fn(),
  supabaseClient: jest.fn(),
}));
jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { AdminDashboardService } from '../../modules/admin/services/admin-dashboard.service';
import { supabaseAdmin } from '../../database/supabase.client';
import {
  createMockSupabaseClient,
  createMockQueryChain,
  createMockConfigService,
} from '../helpers/mock-supabase';

describe('AdminDashboardService user counts', () => {
  it('counts people and AI-operated accounts apart', async () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 30 * 86400000).toISOString();
    const users = [
      { id: '1', email: 'ana@mail.com', created_at: now, last_active_at: now },
      { id: '2', email: 'ben@mail.com', created_at: old, last_active_at: old },
      { id: '3', email: 'cal+seed12@mail.com', created_at: now, last_active_at: now },
      { id: '4', email: 'dee+seed13@mail.com', created_at: old, last_active_at: now },
      { id: '5', email: 'eve+SEED14@mail.com', created_at: old, last_active_at: null },
    ];
    const { client } = createMockSupabaseClient();
    client.from.mockImplementation(() =>
      createMockQueryChain({ data: [], error: null, count: 0 }),
    );
    client.from.mockImplementationOnce(() =>
      createMockQueryChain({ data: users, error: null }),
    );
    (supabaseAdmin as jest.Mock).mockReturnValue(client);
    const service = new AdminDashboardService(createMockConfigService({}) as any);

    const { data } = await service.getOverview();

    expect(data!.users.total).toBe(5);
    expect(data!.users.real).toEqual({ total: 2, active_today: 1, new_this_week: 1 });
    expect(data!.users.ai).toEqual({ total: 3, active_today: 2, new_this_week: 1 });
    expect(JSON.stringify(data)).not.toContain('@mail.com');
  });
});
