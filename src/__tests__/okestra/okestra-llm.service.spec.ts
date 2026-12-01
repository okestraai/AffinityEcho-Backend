// Okestra insights run on DeepSeek via Together; the self-hosted vLLM is only a fallback.
import { OkestraLlmService } from '../../modules/okestra/services/okestra-llm.service';
import { supabaseAdmin } from '../../database/supabase.client';
import { createMockQueryChain, createMockConfigService } from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({ supabaseAdmin: jest.fn(), supabaseClient: jest.fn() }));

const insight = { tldr: 'People share tips on burnout.', overallSentiment: 'Positive', keyThemes: ['Burnout'], themes: [], actionItems: [], safetyFlags: [] };
const ok = (content: string) => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }), text: async () => '' });

describe('OkestraLlmService', () => {
  const fetchMock = jest.fn();
  const build = (env: Record<string, string>) => new OkestraLlmService(createMockConfigService(env) as any);

  beforeEach(() => {
    fetchMock.mockReset();
    (global as any).fetch = fetchMock;
    const topic = createMockQueryChain({ data: { id: 't1', title: 'Burnout', content: 'So tired', tags: [], user_id: 'u1' }, error: null });
    const comments = createMockQueryChain({ data: [{ id: 'c1', content: 'Walks help', user_id: 'u3' }], error: null });
    (supabaseAdmin as jest.Mock).mockReturnValue({ from: jest.fn((t: string) => (t === 'forum_topics' ? topic : comments)) });
  });

  it('asks DeepSeek on Together, with thinking off and JSON output', async () => {
    fetchMock.mockResolvedValue(ok(JSON.stringify(insight)));
    const out = await build({ TOGETHER_API_KEY: 'k' }).generateInsights('topic', 't1', 'u2');
    expect(out.tldr).toBe(insight.tldr);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.together.xyz/v1/chat/completions');
    const body = JSON.parse(init.body);
    expect(body.model).toBe('deepseek-ai/DeepSeek-V4.1-Flash');
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to vLLM only when Together fails', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'down' })
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'down' })
      .mockResolvedValueOnce(ok(JSON.stringify(insight)));
    const out = await build({ TOGETHER_API_KEY: 'k', VLLM_CHAT_URL: 'https://vllm.test' }).generateInsights('topic', 't1', 'u2');
    expect(out.tldr).toBe(insight.tldr);
    expect(fetchMock.mock.calls[2][0]).toBe('https://vllm.test/v1/chat/completions');
  }, 15000);
});
