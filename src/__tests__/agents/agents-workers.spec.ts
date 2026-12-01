// Worker agents: dry runs never write, replies stay with test accounts, Nooks never exceed 24h.
import { AgentsWorkersService } from '../../modules/agents/agents-workers.service';
import { AGENTS_DEFAULTS } from '../../modules/agents/agents-settings';
import { supabaseAdmin } from '../../database/supabase.client';
import { createMockQueryChain, createMockConfigService } from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({ supabaseAdmin: jest.fn(), supabaseClient: jest.fn() }));

const member = (id: string) => ({
  id, email: `${id}+seed@x.dev`, username: id, country: 'US', company: 'Google', isStudent: false,
  spaces: ['Google'], bio: '', jobTitle: '', interests: [],
});

describe('AgentsWorkersService', () => {
  let context: any;
  let llm: any;
  let api: any;
  let queue: any;
  let conductor: any;
  let inserts: any[];

  const build = () =>
    new AgentsWorkersService(createMockConfigService({}) as any, context, llm, api, queue, conductor);
  const job = (agent: any, extra: any = {}) => ({ runId: 'r1', agent, dryRun: false, manual: true, ...extra });

  beforeEach(() => {
    inserts = [];
    const chain = createMockQueryChain({ data: null, error: null });
    chain.insert = jest.fn((row: any) => {
      inserts.push(row);
      return Promise.resolve({ error: null });
    });
    (supabaseAdmin as jest.Mock).mockReturnValue({ from: jest.fn(() => chain) });
    context = {
      loadCast: jest.fn().mockResolvedValue([member('a'), member('b'), member('c')]),
      actionsToday: jest.fn().mockResolvedValue(new Map()),
      canSee: jest.fn(() => true),
      isStudentsSpace: jest.fn(() => false),
      voiceCard: jest.fn().mockResolvedValue('Warm.'),
      forums: jest.fn().mockResolvedValue([{ id: 'f1', name: 'Wellbeing', description: '', rules: [], space: null, isOtherTopics: false }]),
      recentTopicTitles: jest.fn().mockResolvedValue([]),
      recentNookTitles: jest.fn().mockResolvedValue([]),
      engageableAuthors: jest.fn().mockResolvedValue(new Set(['a', 'b', 'c'])),
      openThreads: jest.fn(),
      thread: jest.fn(),
    };
    llm = { json: jest.fn() };
    api = { call: jest.fn().mockResolvedValue({ id: 'new1' }) };
    queue = { add: jest.fn() };
    conductor = { addJobs: jest.fn() };
  });

  it('writes a topic through the API as a test account', async () => {
    llm.json.mockResolvedValue({ title: 'Sleep', content: 'Anyone else up at 3am?', tags: ['sleep'], anonymous: true });
    await build().run(job('forum'), AGENTS_DEFAULTS);
    expect(api.call).toHaveBeenCalledWith(expect.objectContaining({ id: expect.any(String) }), 'POST', '/forum/topics', expect.objectContaining({ title: 'Sleep', forumId: 'f1' }));
    expect(inserts[0]).toMatchObject({ status: 'done', created_type: 'topic', created_id: 'new1' });
  });

  it('makes no API calls in a dry run, only a preview', async () => {
    llm.json.mockResolvedValue({ title: 'Sleep', content: 'Anyone else up?', tags: [] });
    await build().run(job('forum', { dryRun: true }), AGENTS_DEFAULTS);
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'dry_run' });
  });

  it('opens Nooks for 1 to 24 hours only, and lines up people to join', async () => {
    llm.json.mockResolvedValue({ title: 'Tonight', description: 'Rough day?', urgency: 'low', hashtags: [], opener: 'Hi all' });
    for (let i = 0; i < 20; i++) await build().run(job('nook'), AGENTS_DEFAULTS);
    const nookCalls = api.call.mock.calls.filter((c: any[]) => c[2] === '/nooks');
    expect(nookCalls.length).toBe(20);
    for (const c of nookCalls) {
      expect(c[3].expiresInHours).toBeGreaterThanOrEqual(1);
      expect(c[3].expiresInHours).toBeLessThanOrEqual(24);
    }
    expect(queue.add).toHaveBeenCalled();
    expect(conductor.addJobs).toHaveBeenCalled();
  });

  it('never replies to content by someone outside the test accounts', async () => {
    context.engageableAuthors.mockResolvedValue(new Set(['a', 'b']));
    context.thread.mockResolvedValue({ type: 'topic', id: 't1', authorId: 'real-person', title: 'x', content: 'y', space: null, where: 'forum', comments: [] });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(llm.json).not.toHaveBeenCalled();
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'skipped' });
  });

  it('replies in context, threaded to the comment it answers, as someone who has not spoken yet', async () => {
    context.thread.mockResolvedValue({
      type: 'topic', id: 't1', authorId: 'a', title: 'Burnout', content: 'So tired', space: null, where: 'forum',
      comments: [{ id: 'c1', userId: 'b', username: 'b', content: 'Same here', parentId: null }],
    });
    llm.json.mockResolvedValue({ content: 'What helped me was a short walk at lunch.', reply_to: 0 });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    const [persona, , path, body] = api.call.mock.calls[0];
    expect(persona.id).toBe('c');
    expect(path).toBe('/forum/comments');
    expect(body).toMatchObject({ topicId: 't1', parentCommentId: 'c1' });
  });
});
