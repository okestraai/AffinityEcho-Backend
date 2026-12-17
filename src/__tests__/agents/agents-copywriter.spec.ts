jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));

import { getPool } from '../../database/pg-client';
import { AgentsCopywriterService, CopyRequest, overlap } from '../../modules/agents/agents-copywriter.service';
import { SUBJECT_MAX, framingOf } from '../../modules/digest/digest-framings';

const PROFILE = {
  job_title: 'Nurse practitioner',
  career_level_encrypted: 'enc:Mid-level',
  skills: ['triage', 'patient care'],
  mentee_interests: ['leadership'],
  mentee_goals: 'Move into a charge nurse role',
  is_student: false,
  last_active_at: new Date(Date.now() - 40 * 86400000).toISOString(),
  created_at: new Date(Date.now() - 200 * 86400000).toISOString(),
  total_posts: 0,
  topic_replies: 2,
  feed_replies: 0,
  nook_messages: 0,
  reactions: 5,
  views: 30,
  joined: ['Healthcare Workers'],
  engaged: ['Career Growth'],
  // Sensitive fields that must never reach the model.
  race_encrypted: 'enc:secret-race',
  gender_encrypted: 'enc:secret-gender',
  company_encrypted: 'enc:secret-company',
  affinity_tags_encrypted: 'enc:secret-tags',
};

const req = (over: Partial<CopyRequest> = {}): CopyRequest => ({
  userId: 'u1',
  name: 'Maria',
  period: 'daily',
  items: [
    { kind: 'topic', text: 'Asking for a raise after a great review', forum: 'Career Growth', replies: 5 },
    { kind: 'nook', text: 'Night shift check-in', forum: null, replies: 9, closesIn: '9h' },
  ],
  newReplies: 0,
  recentSubjects: [],
  fallback: 'Maria, what would you say? "Asking for a raise"',
  seed: 'u1:2026-12-05',
  ...over,
});

const draft = (over: any = {}) => ({
  lead: 0,
  topic: 'asking for a raise after a review',
  preheader: 'Five people have already shared what worked',
  ...over,
});

function setup(opts: { reply?: any; fail?: boolean; env?: Record<string, string> } = {}) {
  (getPool as jest.Mock).mockReturnValue({ query: jest.fn().mockResolvedValue({ rows: [PROFILE] }) });
  const llm = {
    json: jest.fn(async () => {
      if (opts.fail) throw new Error('vllm down');
      return opts.reply ?? { candidates: [draft()] };
    }),
  };
  const config = { get: (k: string) => opts.env?.[k] };
  const encryption = { decrypt: (v: string) => v.replace(/^enc:/, '') };
  const agent = new AgentsCopywriterService(config as any, llm as any, encryption as any);
  return { agent, llm };
}

describe('Copywriter agent', () => {
  it('names the topic and frames it after the member name, which the model never sees', async () => {
    const { agent, llm } = setup();
    const copy = await agent.write(req());
    expect(copy.source).toBe('agent');
    expect(copy.subject.startsWith('Maria, ')).toBe(true);
    expect(copy.subject).toContain('asking for a raise after a review');
    expect(copy.subject.length).toBeLessThanOrEqual(SUBJECT_MAX);
    expect(framingOf(copy.subject)).toBe(copy.angle);
    expect(copy).toMatchObject({ preheader: 'Five people have already shared what worked', lead: 0 });
    const [system, user, options] = (llm.json as jest.Mock).mock.calls[0];
    expect(options).toMatchObject({ prefer: 'vllm', vllmOnly: true });
    const prompt = `${system}\n${user}`;
    // The model never sees the name or sensitive profile fields.
    for (const secret of ['Maria', 'secret-race', 'secret-gender', 'secret-company', 'secret-tags'])
      expect(prompt).not.toContain(secret);
    // It does get work, interests, forums and habits.
    for (const signal of ['Nurse practitioner', 'Mid-level', 'leadership', 'Healthcare Workers', 'Career Growth', 'has never started a conversation'])
      expect(prompt).toContain(signal);
    expect(prompt).toContain('stage: lapsed');
  });

  it('frames a lapsed member with new replies by their situation first', async () => {
    const { agent } = setup();
    // PROFILE is lapsed (40 days away); with replies the replies framing comes first.
    const copy = await agent.write(req({ newReplies: 2 }));
    expect(copy.angle).toBe('replies');
    expect(copy.subject).toBe('Maria, you have replies, plus a talk on asking for a raise after a review');
  });

  it('drops topics that break the rules and keeps the best survivor', async () => {
    const { agent } = setup({
      reply: {
        candidates: [
          draft({ topic: 'raises' }), // too short
          draft({ topic: 'URGENT raise news for everyone' }),
          draft({ topic: '12 people asking for a raise' }), // invented number
          draft({ topic: 'how I asked for my raise' }), // first person
          draft({ topic: 'would you ask for a raise?' }), // a question
          draft({ topic: '"a raise for everyone" now' }), // quotes
          draft({ topic: 'raise talk after reviews 🔥' }),
          draft({ topic: 'a team lunch idea for fridays' }), // nothing from the item
          draft({ lead: 7 }),
          draft({ topic: `${'very '.repeat(12)}long raise` }),
          draft({ lead: 1, topic: 'the night shift check-in crowd' }),
        ],
      },
    });
    const copy = await agent.write(req());
    expect(copy.source).toBe('agent');
    expect(copy.lead).toBe(1);
    expect(copy.subject).toContain('the night shift check-in crowd');
  });

  it('cleans what small models add around the topic', () => {
    const { agent } = setup();
    const t = (topic: string) => agent.review(draft({ topic }), req())?.topic;
    // Seen from the live model: an invented name, the placeholder, an echoed framing, a full stop.
    expect(t('Drew, raise stories after a review')).toBe('raise stories after a review');
    expect(t('{name}, Raise talk after a review')).toBe('raise talk after a review');
    expect(t('Members are talking about asking for a raise')).toBe('asking for a raise');
    expect(t('Asking for a raise after a review.')).toBe('asking for a raise after a review');
    // Older drafts that still say "subject" are read too.
    expect(agent.review({ lead: 0, subject: 'raise talk after a review', preheader: '' } as any, req())?.topic).toBe('raise talk after a review');
  });

  it('keeps a name the item capitalises, and acronyms', () => {
    const { agent } = setup();
    const r = req({ items: [{ kind: 'topic', text: 'Moving to Texas for a remote HR job', forum: null, replies: 2 }] });
    expect(agent.review(draft({ topic: 'Texas moves for remote work' }), r)?.topic).toBe('Texas moves for remote work');
    expect(agent.review(draft({ topic: 'HR jobs that go fully remote' }), r)?.topic).toBe('HR jobs that go fully remote');
    expect(agent.review(draft({ topic: 'Moving states for a remote job' }), r)?.topic).toBe('moving states for a remote job');
  });

  it('drops lines that reveal what it knows about the reader', () => {
    const { agent } = setup();
    expect(agent.review(draft({ preheader: '...five people weighed in' }), req())!.preheader).toBe('Five people weighed in');
    expect(agent.review(draft({ topic: 'as a nurse asking for a raise' }), req())).toBeNull();
    expect(agent.review(draft({ preheader: "you're back, and it's time for that raise" }), req())).toBeNull();
    expect(agent.review(draft({ preheader: 'related to your work' }), req())).toBeNull();
  });

  it('may name AI when the item itself is about it', () => {
    const { agent } = setup();
    const r = req({ items: [{ kind: 'topic', text: 'Is AI changing your job?', forum: null, replies: 3 }] });
    expect(agent.review(draft({ topic: 'AI changing everyday jobs' }), r)).not.toBeNull();
    expect(agent.review(draft({ topic: 'an algorithm for asking for a raise' }), req())).toBeNull();
  });

  it('tries a second draft before falling back', async () => {
    const { agent, llm } = setup();
    (llm.json as jest.Mock)
      .mockRejectedValueOnce(new Error('The model did not return JSON'))
      .mockResolvedValueOnce({ candidates: [draft()] });
    expect((await agent.write(req())).source).toBe('agent');
    expect(llm.json).toHaveBeenCalledTimes(2);
  });

  it("never repeats the framing of the member's recent subjects, and prefers new topics", async () => {
    const recent = [
      'Maria, members are talking about asking for a raise after a review',
      'Maria, what members are discussing: night shifts',
    ];
    const { agent } = setup({
      reply: { candidates: [draft(), draft({ topic: 'what to say after a great review' })] },
    });
    const copy = await agent.write(req({ recentSubjects: recent }));
    expect(['talking', 'comeback']).not.toContain(copy.angle);
    expect(copy.subject).toContain('what to say after a great review');
    expect(overlap('asking for a raise after a review', recent[0])).toBeGreaterThanOrEqual(0.5);
  });

  it('spreads framings across members on the same day', async () => {
    const { agent } = setup();
    const angles = new Set<string>();
    for (let i = 0; i < 8; i++) angles.add((await agent.write(req({ userId: `u${i}`, seed: `u${i}:2026-12-05` }))).angle);
    expect(angles.size).toBeGreaterThanOrEqual(5);
  });

  it('falls back to the template when vLLM fails, nothing passes, or it is switched off', async () => {
    expect(await setup({ fail: true }).agent.write(req({ fallbackFraming: 'ask' }))).toEqual({
      subject: req().fallback, angle: 'ask', source: 'template',
    });
    expect((await setup({ reply: { candidates: [draft({ topic: 'no' })] } }).agent.write(req())).source).toBe('template');
    const off = setup({ env: { DIGEST_COPYWRITER: 'off' } });
    expect((await off.agent.write(req())).source).toBe('template');
    expect(off.llm.json).not.toHaveBeenCalled();
  });
});
