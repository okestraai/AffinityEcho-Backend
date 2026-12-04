// Worker agents: dry runs never write, nobody replies to their own words, timing looks human.
import {
  AgentsWorkersService,
  actsFor,
  chooseReply,
  followUpDelays,
  isBusy,
  nearDuplicate,
  newsyTell,
  similarTake,
  rankForums,
  replyAllowed,
} from '../../modules/agents/agents-workers.service';
import { manualOffset } from '../../modules/agents/agents-conductor.service';
import { AGENTS_DEFAULTS } from '../../modules/agents/agents-settings';
import { humanize, pickStyle, styleLine } from '../../modules/agents/agents-prompts';
import { supabaseAdmin } from '../../database/supabase.client';
import { createMockQueryChain, createMockConfigService } from '../helpers/mock-supabase';

jest.mock('../../database/supabase.client', () => ({ supabaseAdmin: jest.fn(), supabaseClient: jest.fn() }));

const MIN = 60 * 1000;
const member = (id: string) => ({
  id, email: `${id}+seed@x.dev`, username: id, country: 'US', company: 'Google', isStudent: false,
  spaces: ['Google'], bio: '', jobTitle: '', interests: [],
});
const old = () => Date.now() - 2 * 60 * MIN;
const thread = (authorId: string, comments: { id: string; userId: string; parentId?: string | null }[]) => ({
  type: 'topic' as const, id: 't1', authorId, title: 'Burnout', content: 'So tired', space: null, where: 'forum',
  createdAt: old(),
  comments: comments.map((c) => ({ username: c.userId, content: `hi from ${c.userId}`, parentId: null, createdAt: old(), ...c })),
});

describe('AgentsWorkersService', () => {
  let context: any;
  let llm: any;
  let api: any;
  let queue: any;
  let conductor: any;
  let inserts: any[];

  const build = () => {
    const s = new AgentsWorkersService(createMockConfigService({}) as any, context, llm, api, queue, conductor);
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
      actionsTodayFor: jest.fn().mockResolvedValue(0),
      forumActivity: jest.fn().mockResolvedValue(new Map()),
      recentCreations: jest.fn().mockResolvedValue([]),
      canSee: jest.fn(() => true),
      isStudentsSpace: jest.fn(() => false),
      voiceCard: jest.fn().mockResolvedValue('Warm.'),
      forums: jest.fn().mockResolvedValue([{ id: 'f1', name: 'Wellbeing', description: '', rules: [], space: null, isOtherTopics: false }]),
      recentTopicTitles: jest.fn().mockResolvedValue([]),
      recentNookTitles: jest.fn().mockResolvedValue([]),
      recentPostSnippets: jest.fn().mockResolvedValue([]),
      engageableAuthors: jest.fn().mockResolvedValue(new Set(['a', 'b', 'c'])),
      engageTargets: jest.fn().mockResolvedValue([]),
      alreadyDone: jest.fn().mockResolvedValue(new Set()),
      openThreads: jest.fn(),
      thread: jest.fn(),
    };
    llm = { json: jest.fn() };
    api = { call: jest.fn().mockResolvedValue({ id: 'new1' }) };
    queue = { add: jest.fn() };
    conductor = { addJobs: jest.fn(), extraJobs: jest.fn((_job: any, want: number) => Promise.resolve(want)) };
  });

  it('writes a topic through the API, then lines up 1 to 4 replies inside the hour', async () => {
    llm.json.mockResolvedValue({ title: 'Sleep', content: 'Anyone else up at 3am?', tags: ['sleep'], anonymous: true });
    await build().run(job('forum'), AGENTS_DEFAULTS);
    expect(api.call).toHaveBeenCalledWith(expect.objectContaining({ id: expect.any(String) }), 'POST', '/forum/topics', expect.objectContaining({ title: 'Sleep', forumId: 'f1' }));
    expect(inserts[0]).toMatchObject({ status: 'done', created_type: 'topic', created_id: 'new1' });
    const replies = queue.add.mock.calls;
    expect(replies.length).toBeGreaterThanOrEqual(1);
    expect(replies.length).toBeLessThanOrEqual(4);
    for (const [, data, opts] of replies) {
      expect(data).toMatchObject({ agent: 'conversation', target: { type: 'topic', id: 'new1' } });
      expect(opts.delay).toBeGreaterThan(0);
      expect(opts.delay).toBeLessThanOrEqual(60 * MIN);
    }
  });

  const withNews = (assignment: any) => {
    const news = { assign: jest.fn().mockResolvedValue(assignment) };
    const s = new AgentsWorkersService(createMockConfigService({}) as any, context, llm, api, queue, conductor, undefined, news as any);
    s.rng = () => 0.99;
    jest.spyOn(s as any, 'pause').mockResolvedValue(undefined);
    return { s, news };
  };
  const rto = { theme: { rank: 1, title: 'RTO mandates', category: 'work', summary: '', angle: 'How are commutes going?', sourceCount: 4 }, mode: 'ripple', brief: "What is on people's minds this week, and on yours: RTO mandates." };

  it('writes a topic around the assigned news theme and records the theme on the action', async () => {
    const { s, news } = withNews(rto);
    llm.json.mockResolvedValue({ title: 'Back in the office 4 days', content: 'My commute doubled and I miss my dog.', tags: [] });
    await s.run(job('forum'), AGENTS_DEFAULTS);
    expect(news.assign).toHaveBeenCalledWith(AGENTS_DEFAULTS, expect.any(Function), expect.stringContaining('Wellbeing'));
    expect(llm.json.mock.calls[0][1]).toContain("What is on people's minds this week, and on yours: RTO mandates.");
    expect(inserts[0]).toMatchObject({ status: 'done', preview: 'Back in the office 4 days: My commute doubled and I miss my dog.', news_theme: 'RTO mandates', news_mode: 'ripple' });
  });

  it('redrafts a post that reads like news commentary, and skips it if the redraft does too', async () => {
    const { s } = withNews(rto);
    llm.json
      .mockResolvedValueOnce({ content: 'In light of the recent return-to-office news, how is everyone coping? Thoughts?' })
      .mockResolvedValueOnce({ content: 'First week back in the office four days. Packed lunch, forgot my badge, survived.' });
    await s.run(job('feed'), AGENTS_DEFAULTS);
    expect(llm.json).toHaveBeenCalledTimes(2);
    expect(llm.json.mock.calls[1][1]).toContain('read like commentary on the news ("In light of")');
    expect(inserts[0]).toMatchObject({ status: 'done', news_theme: 'RTO mandates' });

    inserts.length = 0;
    llm.json.mockReset().mockResolvedValue({ content: 'According to the headlines, offices are filling up again.' });
    await s.run(job('feed'), AGENTS_DEFAULTS);
    expect(inserts[0]).toMatchObject({ status: 'skipped', error: 'Read like news commentary twice: "headlines"' });
  });

  it('leaves content without an assigned theme on the usual subjects', async () => {
    const { s } = withNews(null);
    llm.json.mockResolvedValue({ content: 'Made soup for the week. Small win.' });
    await s.run(job('feed'), AGENTS_DEFAULTS);
    expect(llm.json.mock.calls[0][1]).toContain('Subject area this time:');
    expect(inserts[0]).not.toHaveProperty('news_theme');
  });

  it('starts topics in the quietest forum the cast can reach', async () => {
    context.forums.mockResolvedValue([
      { id: 'busy', name: 'Parenting', description: '', rules: [], space: null, isOtherTopics: false },
      { id: 'quiet', name: 'Money & Life', description: '', rules: [], space: null, isOtherTopics: false },
      { id: 'nobody', name: 'Wellbeing', description: '', rules: [], space: 'Staples Canada', isOtherTopics: false },
    ]);
    context.canSee.mockImplementation((_m: any, space: string | null) => space !== 'Staples Canada');
    context.forumActivity.mockResolvedValue(new Map([['busy', { recent: 9, lastAt: Date.now() }]]));
    llm.json.mockResolvedValue({ title: 'Rent went up again', content: 'Third year in a row.', tags: [] });
    await build().run(job('forum'), AGENTS_DEFAULTS);
    expect(api.call).toHaveBeenCalledWith(expect.anything(), 'POST', '/forum/topics', expect.objectContaining({ forumId: 'quiet' }));
  });

  it('gives the work to the accounts used least this week', async () => {
    context.actionsRecent.mockResolvedValue(new Map([['a', 30], ['c', 12]]));
    llm.json.mockResolvedValue({ content: 'Paid off the last of my card today.', tags: [] });
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(api.call.mock.calls[0][0].id).toBe('b');
  });

  it('spreads posts across the cast instead of reusing a few accounts', () => {
    const counts = new Map<string, number>();
    const ids = Array.from({ length: 50 }, (_, i) => `m${i}`);
    for (let i = 0; i < 200; i++) {
      const first = rankForums(ids.map((id) => ({ id })), new Map([...counts].map(([k, n]) => [k, { recent: n, lastAt: 0 }])))[0].id;
      counts.set(first, (counts.get(first) ?? 0) + 1);
    }
    expect(counts.size).toBe(50);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(8);
  });

  it('rewrites a post that retells a recent story, and drops it if it still does', async () => {
    context.recentCreations.mockResolvedValue(['Working late again and my kid asked if I still loved them: That hit hard. I work at a bank, long hours, and last night my 7-year-old asked, "Do you still love me?"']);
    llm.json.mockResolvedValue({ content: 'Late night at work again and my son asked if I still love him. That hurt. Long hours at the bank and he asked me straight out.', tags: [] });
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(llm.json).toHaveBeenCalledTimes(2);
    expect(llm.json.mock.calls[1][1]).toContain('too close to something already posted');
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'skipped' });

    llm.json.mockReset();
    llm.json
      .mockResolvedValueOnce({ content: 'Late night at work again and my son asked if I still love him. Long hours at the bank.', tags: [] })
      .mockResolvedValueOnce({ content: "Finally learned to make my grandmother's jollof without calling her.", tags: [] });
    await build().run(job('feed'), AGENTS_DEFAULTS);
    expect(api.call).toHaveBeenCalledWith(expect.anything(), 'POST', '/feeds/posts', expect.objectContaining({ content: expect.stringContaining('jollof') }));
  });

  it('spots retold stories but not posts that merely share a subject', () => {
    const recent = ['Working late again and my kid asked if I still loved them: That hit hard. I work at a bank, long hours, and last night my 7-year-old asked, "Do you still love me?" I said yes, of course.'];
    expect(nearDuplicate({ title: 'My son asked if I still love him after another late night', body: 'Bank hours are brutal.' }, recent)).not.toBeNull();
    expect(nearDuplicate({ title: 'My daughter wants me at her recital', body: 'It clashes with quarter end. I am going anyway and telling my manager tomorrow.' }, recent)).toBeNull();
    expect(nearDuplicate({ body: 'Negotiated a raise today. Brought numbers, stayed calm, got eight percent.' }, recent)).toBeNull();
  });

  it('makes no API calls in a dry run, only a preview', async () => {
    llm.json.mockResolvedValue({ title: 'Sleep', content: 'Anyone else up?', tags: [] });
    await build().run(job('forum', { dryRun: true }), AGENTS_DEFAULTS);
    expect(api.call).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'dry_run' });
  });

  it('opens Nooks for 1 to 24 hours, never posts in them as the creator, and lines up others', async () => {
    llm.json.mockResolvedValue({ title: 'Tonight', description: 'Rough day — anyone around?', urgency: 'low', hashtags: [] });
    for (let i = 0; i < 20; i++) await build().run(job('nook'), AGENTS_DEFAULTS);
    const nookCalls = api.call.mock.calls.filter((c: any[]) => c[2] === '/nooks');
    expect(nookCalls.length).toBe(20);
    for (const c of nookCalls) {
      expect(c[3].expiresInHours).toBeGreaterThanOrEqual(1);
      expect(c[3].expiresInHours).toBeLessThanOrEqual(24);
      expect(c[3].description).not.toContain('—');
    }
    expect(api.call.mock.calls.some((c: any[]) => /\/messages$/.test(c[2]))).toBe(false);
    expect(queue.add).toHaveBeenCalled();
    expect(conductor.extraJobs).toHaveBeenCalled();
  });

  it('never replies to content by someone outside the test accounts', async () => {
    context.engageableAuthors.mockResolvedValue(new Set(['a', 'b']));
    context.thread.mockResolvedValue({ ...thread('real-person', []) });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(llm.json).not.toHaveBeenCalled();
    expect(api.call).not.toHaveBeenCalled();
    expect(inserts[0]).toMatchObject({ status: 'skipped' });
  });

  it('replies in context, threaded to the comment it answers, as someone who has not spoken yet', async () => {
    context.thread.mockResolvedValue(thread('a', [{ id: 'c1', userId: 'b' }]));
    llm.json.mockResolvedValue({ content: 'b, what helped me was a short walk at lunch.', reply_to: 0 });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    const [persona, , path, body] = api.call.mock.calls[0];
    expect(persona.id).toBe('c');
    expect(path).toBe('/forum/comments');
    expect(body).toMatchObject({ topicId: 't1', parentCommentId: 'c1', content: 'What helped me was a short walk at lunch.' });
  });

  it('joins a company forum before commenting in it for the first time', async () => {
    context.isForumMember = jest.fn().mockResolvedValue(false);
    context.thread.mockResolvedValue({ ...thread('a', [{ id: 'c1', userId: 'b' }]), space: 'Google', forumId: 'f9' });
    llm.json.mockResolvedValue({ content: 'Same team, same feeling.', reply_to: null });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(api.call.mock.calls.map((c: any[]) => c[2])).toEqual(['/forum/f9/join', '/forum/comments']);

    api.call.mockClear();
    context.isForumMember.mockResolvedValue(true);
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(api.call.mock.calls.map((c: any[]) => c[2])).toEqual(['/forum/comments']);
  });

  it('lets the author answer only under someone else\'s comment', async () => {
    context.loadCast.mockResolvedValue([member('a'), member('b')]);
    context.thread.mockResolvedValue(thread('a', [{ id: 'c1', userId: 'b' }]));
    llm.json.mockResolvedValue({ content: 'Thanks, I tried that today.', reply_to: null });
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    const [persona, , , body] = api.call.mock.calls[0];
    expect(persona.id).toBe('a');
    expect(body.parentCommentId).toBe('c1');
  });

  it('waits when someone commented moments ago, instead of piling on', async () => {
    const busy = thread('a', [{ id: 'c1', userId: 'b' }]);
    busy.comments[0].createdAt = Date.now() - 30 * 1000;
    context.thread.mockResolvedValue(busy);
    await build().run(job('conversation', { target: { type: 'topic', id: 't1' } }), AGENTS_DEFAULTS);
    expect(llm.json).not.toHaveBeenCalled();
    expect(queue.add).toHaveBeenCalledWith('agent', expect.objectContaining({ deferred: 1 }), expect.objectContaining({ delay: expect.any(Number) }));
  });

  it('turns an engagement decision into separate jobs, minutes apart, then acts a few seconds apart', async () => {
    context.engageTargets.mockResolvedValue([
      { kind: 'post', id: 'p1', authorId: 'x', text: 'A win today', space: null },
      { kind: 'topic', id: 't1', authorId: 'y', text: 'Advice?', space: null },
    ]);
    // Items are shuffled before the model sees them, so both decisions are alike.
    llm.json.mockResolvedValue({ decisions: [{ i: 0, reaction: 'inspired', like: true }, { i: 1, reaction: 'inspired', like: true }] });
    const svc = build();
    await svc.run(job('engagement'), AGENTS_DEFAULTS);
    expect(api.call).not.toHaveBeenCalled();
    const items = queue.add.mock.calls.map((c: any[]) => c);
    expect(items).toHaveLength(2);
    expect(items[1][2].delay).toBeGreaterThan(items[0][2].delay);
    for (const [, data, opts] of items) {
      expect(data.engage).toBeDefined();
      expect(opts.delay).toBeLessThanOrEqual(60 * MIN);
    }

    const pause = jest.spyOn(svc as any, 'pause');
    await svc.run(items.find((c: any[]) => c[1].engage.item.kind === 'post')[1], AGENTS_DEFAULTS);
    expect(api.call.mock.calls.map((c: any[]) => c[2])).toEqual(['/feeds/posts/p1', '/feeds/post/p1/like', '/feeds/post/p1/react']);
    expect(pause).toHaveBeenCalledTimes(2);
  });

  it('stops an account at its daily limit, even partway through one item', async () => {
    const act = { memberId: 'a', item: { kind: 'post', id: 'p1', authorId: 'x', text: 'A win' }, reaction: 'inspired', like: true, bookmark: true, follow: false, join: false };
    // 10 done before this item; the limit is 12, so only two of its actions may happen.
    let done = 10;
    context.actionsTodayFor.mockImplementation(async () => done);
    api.call.mockImplementation(async () => {
      done += 1;
      return {};
    });
    await build().run(job('engagement', { engage: act }), { ...AGENTS_DEFAULTS, max_per_persona: 12 });
    expect(api.call).toHaveBeenCalledTimes(2);
    expect(inserts.at(-1)).toMatchObject({ status: 'skipped', error: expect.stringContaining('Daily limit of 12 reached') });

    api.call.mockClear();
    done = 12;
    await build().run(job('engagement', { engage: act }), { ...AGENTS_DEFAULTS, max_per_persona: 12 });
    expect(api.call).not.toHaveBeenCalled();
  });
});

describe('who may reply', () => {
  it('never lets anyone reply under their own comment or comment top-level twice (200 random threads)', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    let seed = 7;
    const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let n = 0; n < 200; n++) {
      const author = ids[Math.floor(rng() * ids.length)];
      const comments: any[] = [];
      for (let k = 0; k < Math.floor(rng() * 7); k++) {
        const parent = comments.length && rng() < 0.5 ? comments[Math.floor(rng() * comments.length)] : null;
        comments.push({ id: `c${k}`, userId: ids[Math.floor(rng() * ids.length)], parentId: parent?.id ?? null });
      }
      const t = thread(author, comments);
      const people = ids.filter(() => rng() < 0.7);
      const plan = chooseReply(t, people, rng);
      if (!plan) continue;
      expect(people).toContain(plan.memberId);
      if (plan.mode === 'new') {
        expect(plan.memberId).not.toBe(author);
        expect(t.comments.some((c) => c.userId === plan.memberId)).toBe(false);
        for (const i of plan.allowed) expect(replyAllowed(t, plan.memberId, t.comments[i])).toBe(true);
        expect(replyAllowed(t, plan.memberId, null)).toBe(true);
      } else {
        expect(plan.parent).not.toBeNull();
        expect(plan.parent!.userId).not.toBe(plan.memberId);
        if (plan.mode === 'author') expect(plan.memberId).toBe(author);
      }
    }
  });

  it('blocks top-level comments by the author or by someone who already commented', () => {
    const t = thread('a', [{ id: 'c1', userId: 'b' }]);
    expect(replyAllowed(t, 'a', null)).toBe(false);
    expect(replyAllowed(t, 'b', null)).toBe(false);
    expect(replyAllowed(t, 'b', t.comments[0])).toBe(false);
    expect(replyAllowed(t, 'a', t.comments[0])).toBe(true);
    expect(replyAllowed(t, 'c', null)).toBe(true);
  });

  it('brings someone back only to answer another person', () => {
    const t = thread('a', [{ id: 'c1', userId: 'b' }, { id: 'c2', userId: 'c', parentId: 'c1' }]);
    const plan = chooseReply(t, ['b', 'c'], () => 0.5);
    expect(plan).toMatchObject({ mode: 'return' });
    expect(plan!.parent!.userId).not.toBe(plan!.memberId);
  });
});

describe('timing', () => {
  it('spaces replies out after a thread, and fits them into the window', () => {
    for (let i = 0; i < 50; i++) {
      const day = followUpDelays(4, 12 * 60 * MIN);
      expect(day[0]).toBeGreaterThanOrEqual(8 * MIN);
      for (let k = 1; k < day.length; k++) expect(day[k] - day[k - 1]).toBeGreaterThanOrEqual(5 * MIN - 1);
      const hour = followUpDelays(4, 25 * MIN);
      for (const d of hour) expect(d).toBeLessThanOrEqual(25 * MIN);
    }
    expect(followUpDelays(0, 60 * MIN)).toEqual([]);
  });

  it('spreads a manual run over the hour, threads in the first 40 minutes', () => {
    for (let i = 0; i < 100; i++) {
      expect(manualOffset('forum')).toBeLessThan(40 * MIN);
      const reply = manualOffset('conversation');
      expect(reply).toBeGreaterThanOrEqual(5 * MIN);
      expect(reply).toBeLessThan(60 * MIN);
    }
  });

  it('treats a thread as busy only right after activity', () => {
    const t = thread('a', [{ id: 'c1', userId: 'b' }]);
    expect(isBusy(t)).toBe(false);
    t.comments[0].createdAt = Date.now() - 60 * 1000;
    expect(isBusy(t)).toBe(true);
  });
});

describe('writing like a person', () => {
  it('removes dashes, a leading username and wrapping quotes', () => {
    expect(humanize('"mayas487, that hit home — truly."', ['mayas487'])).toBe('That hit home, truly.');
    expect(humanize('@sam: same here')).toBe('Same here');
    expect(humanize('Honestly, same.')).toBe('Honestly, same.');
    expect(humanize('3–5 days')).toBe('3–5 days');
  });

  it('varies length and endings, and says so in the prompt', () => {
    const styles = Array.from({ length: 400 }, () => pickStyle('comment'));
    const questions = styles.filter((s) => s.question).length / styles.length;
    expect(questions).toBeGreaterThan(0.1);
    expect(questions).toBeLessThan(0.3);
    expect(new Set(styles.map((s) => s.words[0])).size).toBe(3);
    expect(styleLine({ words: [3, 20], question: false, tone: 'wry', casual: false })).toContain('Do not end with a question');
  });

  it('skips toggles already done and never follows on a view alone', () => {
    const act = { memberId: 'a', item: { kind: 'post' as const, id: 'p1', authorId: 'b', text: '' }, reaction: null, like: true, bookmark: false, follow: true, join: false };
    expect(actsFor(act, new Set(['p1:like'])).map((a) => a.action)).toEqual(['view']);
  });
});

describe('newsyTell', () => {
  it('catches posts written about the news instead of lived', () => {
    for (const t of [
      'In light of the layoffs, how is everyone?',
      'With the recent changes to visas, I am worried.',
      'Amid all of this, I am tired.',
      'As we navigate these uncertain times',
      "In today's economy nothing is safe",
      'Saw the news about the jobs report',
      'The headlines this week are wild',
      'Experts say burnout is rising',
      'According to a new survey',
      "Let's discuss pay transparency",
      "It's important to remember our rights",
      'Has this sparked a debate at your work?',
      'Office four days a week now. Thoughts?',
      'What are your thoughts on this?',
    ])
      expect(newsyTell(t)).not.toBeNull();
  });

  it('passes ordinary first-person posts', () => {
    for (const t of [
      'My manager emailed about office days again. Packed my lunch at 6am like it is 2019.',
      'Told my mom I might not get the raise this year. She asked if I was eating enough.',
      'Anyone else renewing a visa this month? My appointment got moved twice.',
      'Not pushing for a promotion right now with everyone getting cut. Just keeping my head down.',
    ])
      expect(newsyTell(t)).toBeNull();
  });
});

describe('similarTake', () => {
  const taken = [
    'My brother got laid off last month and I am watching him send applications into silence.',
    'Office four days a week now. Packed lunch at 6am, forgot my badge, survived the commute.',
  ];

  it('catches a take that leans on the same person in the writer’s life', () => {
    expect(similarTake({ body: 'Cooked dinner for my brother after his company cut half the team.' }, taken)).toBe(taken[0]);
  });

  it('catches a take that retells the same moment in other words', () => {
    expect(similarTake({ body: 'Back to the office four days, packed my lunch early, forgot the badge again.' }, taken)).toBe(taken[1]);
  });

  it('lets a genuinely different take on the same story through', () => {
    expect(similarTake({ body: 'Our team lead asked who wants the early shift so the parking lot is less of a fight. I said yes for the quiet.' }, taken)).toBeNull();
    expect(similarTake({ title: 'Should I still ask for a raise?', body: 'Review is Friday and my manager already hinted budgets are tight.' }, taken)).toBeNull();
  });
});
