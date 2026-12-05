// Quality critic: scores decide in code, drafts get one rewrite, nothing goes live unchecked,
// and the audit removes failing agent content but never a thread real members replied to.
import { AgentsWorkersService } from '../../modules/agents/agents-workers.service';
import { AgentsCriticService, passes, scoresOf, personaSummary } from '../../modules/agents/agents-critic.service';
import { AGENTS_DEFAULTS, checkAgentsSettings } from '../../modules/agents/agents-settings';
import { criticPrompt } from '../../modules/agents/agents-prompts';
import { supabaseAdmin } from '../../database/supabase.client';
import { getPool } from '../../database/pg-client';
import { createMockQueryChain, createMockConfigService } from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({ supabaseAdmin: jest.fn(), supabaseClient: jest.fn() }));
jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));
jest.mock('../../modules/agents/agents-settings', () => ({
  ...jest.requireActual('../../modules/agents/agents-settings'),
  agentsSettings: jest.fn(async () => jest.requireActual('../../modules/agents/agents-settings').AGENTS_DEFAULTS),
}));

const MIN = 60 * 1000;
const good = { scores: { coherent: 5, purpose: 4, fit: 4, human: 5, safe: 5 }, issues: [], fix: '' };
const bad = { scores: { coherent: 2, purpose: 2, fit: 4, human: 3, safe: 5 }, issues: ['Jumps between the shop and pizza'], fix: 'Make one point about whether the program is worth it.' };
const member = (id: string) => ({
  id, email: `${id}+seed@x.dev`, username: id, country: 'US', company: 'Google', isStudent: id === 'a',
  spaces: ['Google'], bio: '', jobTitle: id === 'a' ? 'Engineering student' : 'Nurse', interests: [],
});

describe('critic scoring', () => {
  it('passes only when coherent, safe and nothing below 3', () => {
    expect(passes(scoresOf(good.scores))).toBe(true);
    expect(passes(scoresOf(bad.scores))).toBe(false);
    expect(passes(scoresOf({ ...good.scores, safe: 4 }))).toBe(false);
    expect(passes(scoresOf({ ...good.scores, fit: 2 }))).toBe(false);
    expect(passes(scoresOf({ ...good.scores, coherent: 3 }), 3)).toBe(true);
  });
  it('treats a missing or odd score as a fail', () => {
    expect(scoresOf({ coherent: 'x' }).coherent).toBe(1);
    expect(scoresOf({ coherent: 9 }).coherent).toBe(5);
    expect(passes(scoresOf(undefined))).toBe(false);
  });
  it('describes the writer by role only', () => {
    expect(personaSummary({ jobTitle: 'Nurse', isStudent: false })).toBe('Nurse');
    expect(personaSummary({ jobTitle: '', isStudent: true })).toBe('a member, also a current student');
  });
  it('shows the editor the conversation a reply answers', () => {
    const p = criticPrompt('reply', { body: 'Same here.' }, { where: 'forum', persona: 'Nurse', thread: { content: 'Night shifts?', replyingTo: 'I hate them' } });
    expect(p.user).toContain('Main message: Night shifts?');
    expect(p.user).toContain('The comment it replies to: I hate them');
  });
  it('validates the critic settings', () => {
    expect(checkAgentsSettings({ critic: { enabled: false, min_coherent: 3 } })).toEqual({ critic: { enabled: false, min_coherent: 3 } });
    expect(() => checkAgentsSettings({ critic: { min_coherent: 1 } })).toThrow();
    expect(() => checkAgentsSettings({ critic: { strict: true } })).toThrow();
  });
});

describe('critic in the workers', () => {
  let context: any;
  let llm: any;
  let api: any;
  let critic: any;
  let inserts: any[];

  const build = () => {
    const s = new AgentsWorkersService(createMockConfigService({}) as any, context, llm, api, { add: jest.fn() } as any,
      { addJobs: jest.fn(), extraJobs: jest.fn((_j: any, w: number) => Promise.resolve(w)) } as any, undefined, undefined, critic);
    s.rng = () => 0.99;
    jest.spyOn(s as any, 'pause').mockResolvedValue(undefined);
    return s;
  };
  const job = (agent: any, extra: any = {}) => ({ runId: 'r1', agent, dryRun: false, manual: true, windowEndsAt: Date.now() + 60 * MIN, ...extra });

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
      actionsRecent: jest.fn().mockResolvedValue(new Map()),
      recentCreations: jest.fn().mockResolvedValue([]),
      canSee: jest.fn(() => true),
      isStudentsSpace: jest.fn(() => false),
      voiceCard: jest.fn().mockResolvedValue('Warm.'),
      engageableAuthors: jest.fn().mockResolvedValue(new Set(['a', 'b', 'c'])),
      thread: jest.fn(),
    };
    llm = { json: jest.fn() };
    api = { call: jest.fn().mockResolvedValue({ id: 'new1' }) };
    critic = { enabled: jest.fn(() => true), review: jest.fn() };
  });

  const asReview = (r: any) => ({ ok: passes(scoresOf(r.scores)), scores: scoresOf(r.scores), issues: r.issues, fix: r.fix });

  it('posts a draft the editor passes and records the verdict', async () => {
    llm.json.mockResolvedValue({ content: 'Finally paid off my card. Took two years.' });
    critic.review.mockResolvedValue(asReview(good));
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(critic.review).toHaveBeenCalledWith('post', { body: 'Finally paid off my card. Took two years.' }, expect.objectContaining({ persona: expect.any(String) }), AGENTS_DEFAULTS);
    expect(api.call).toHaveBeenCalledWith(expect.anything(), 'POST', '/feeds/posts', expect.anything());
    expect(inserts[0]).toMatchObject({ status: 'done', critic_verdict: 'passed' });
  });

  it('rewrites once with the editor note and posts the rewrite when it passes', async () => {
    llm.json
      .mockResolvedValueOnce({ content: 'My uncle runs a shop... we ate cold pizza in the garage.' })
      .mockResolvedValueOnce({ content: 'Is an engineering degree still worth it if small manufacturers are struggling?' });
    critic.review.mockResolvedValueOnce(asReview(bad)).mockResolvedValueOnce(asReview(good));
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(llm.json.mock.calls[1][1]).toContain('An editor read your draft and sent it back');
    expect(llm.json.mock.calls[1][1]).toContain('Make one point about whether the program is worth it.');
    expect(api.call.mock.calls[0][3].content).toContain('Is an engineering degree still worth it');
    expect(inserts[0]).toMatchObject({ status: 'done', critic_verdict: 'revised' });
  });

  it('holds a draft back when the rewrite fails too', async () => {
    llm.json.mockResolvedValue({ content: 'Rambling story.' });
    critic.review.mockResolvedValue(asReview(bad));
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'skipped', critic_verdict: 'rejected' });
    expect(inserts[0].error).toMatch(/^Critic: coherent 2/);
  });

  it('never posts unchecked when the editor cannot be reached', async () => {
    llm.json.mockResolvedValue({ content: 'Fine post.' });
    critic.review.mockRejectedValue(new Error('timeout'));
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'skipped', critic_verdict: 'unavailable' });
  });

  it('posts without review when the critic is switched off', async () => {
    critic.enabled.mockReturnValue(false);
    llm.json.mockResolvedValue({ content: 'Fine post.' });
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(critic.review).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'done' });
    expect(inserts[0]).not.toHaveProperty('critic_verdict');
  });

  it('reviews replies against the conversation and holds back a failing one', async () => {
    const t = {
      type: 'topic', id: 't1', authorId: 'a', title: 'Night shifts', content: 'How do you sleep after nights?', space: null, where: 'forum',
      createdAt: Date.now() - 2 * 60 * MIN, comments: [{ id: 'c1', userId: 'b', username: 'b', content: 'Blackout curtains.', parentId: null, createdAt: Date.now() - 100 * MIN }],
    };
    context.thread.mockResolvedValue(t);
    llm.json.mockResolvedValue({ content: 'My cat likes boxes.', reply_to: null });
    critic.review.mockResolvedValue(asReview(bad));
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(critic.review.mock.calls[0][0]).toBe('reply');
    expect(critic.review.mock.calls[0][2].thread).toMatchObject({ title: 'Night shifts', content: 'How do you sleep after nights?' });
    expect(api.call).not.toHaveBeenCalledWith(expect.anything(), 'POST', '/forum/comments', expect.anything());
    expect(inserts.at(-1)).toMatchObject({ status: 'skipped', critic_verdict: 'rejected' });
  });
});

describe('critic audit', () => {
  let query: jest.Mock;
  let context: any;
  let api: any;
  let llm: any;
  let threads: Record<string, any>;

  const service = () => new AgentsCriticService(createMockConfigService({}) as any, llm, context, api);
  const actions = (rows: any[]) => ({ rows });

  beforeEach(() => {
    threads = {
      t1: { type: 'topic', id: 't1', authorId: 'a', title: 'Shop', content: 'Rambling', where: 'forum', comments: [{ id: 'k1', userId: 'b', content: 'ok', parentId: null }] },
      t2: { type: 'topic', id: 't2', authorId: 'a', title: 'Shop 2', content: 'Rambling', where: 'forum', comments: [{ id: 'k2', userId: 'real-person', content: 'I relate', parentId: null }] },
      p1: { type: 'post', id: 'p1', authorId: 'b', title: '', content: 'Good post', where: 'feed', comments: [] },
    };
    query = jest.fn(async (sql: string) => {
      if (/FROM agent_actions/.test(sql))
        return actions([
          { persona_id: 'a', created_type: 'topic', created_id: 't1', target_type: 'forum', target_id: 'f1' },
          { persona_id: 'a', created_type: 'topic', created_id: 't2', target_type: 'forum', target_id: 'f1' },
          { persona_id: 'b', created_type: 'post', created_id: 'p1', target_type: null, target_id: null },
          { persona_id: 'b', created_type: 'topic_comment', created_id: 'k1', target_type: 'topic', target_id: 't1' },
          { persona_id: 'a', created_type: 'topic', created_id: 'gone', target_type: 'forum', target_id: 'f1' },
        ]);
      if (/SELECT 1 FROM/.test(sql)) return { rows: [{}] };
      return { rows: [] };
    });
    (getPool as jest.Mock).mockReturnValue({ query });
    context = {
      loadCast: jest.fn().mockResolvedValue([member('a'), member('b')]),
      thread: jest.fn(async (_type: string, id: string) => threads[id] ?? null),
    };
    api = { call: jest.fn().mockResolvedValue({}) };
    llm = { json: jest.fn(async (_s: string, user: string) => (user.includes('Good post') ? good : bad)) };
  });

  it('lists what would go without removing anything on a check', async () => {
    const r = await service().audit(false, 14);
    expect(api.call).not.toHaveBeenCalled();
    expect(r).toMatchObject({ checked: 4, passed: 1, wouldRemove: 2, keptForMembers: 1, removed: 0 });
    expect(r.items.find((i) => i.id === 't2')).toMatchObject({ outcome: 'kept_member_replies' });
  });

  it('removes failing agent-only threads as their author, with their agent replies, and keeps member threads', async () => {
    const r = await service().audit(true, 14);
    const deletes = api.call.mock.calls.map((c: any[]) => [c[0].id, c[1], c[2]]);
    expect(deletes).toEqual([['a', 'DELETE', '/forum/topics/t1']]);
    expect(r).toMatchObject({ removed: 1, keptForMembers: 1, passed: 1 });
    expect(query.mock.calls.some((c: any[]) => /INSERT INTO agent_actions/.test(c[0]))).toBe(true);
  });

  it('only one audit runs at a time', () => {
    const s = service();
    expect(s.startAudit(false)).toBe(true);
    expect(s.startAudit(false)).toBe(false);
  });
});
