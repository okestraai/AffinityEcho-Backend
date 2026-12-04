jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));

import { getPool } from '../../database/pg-client';
import { AgentsCopywriterService, CopyRequest, overlap } from '../../modules/agents/agents-copywriter.service';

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
  angle: 'question',
  lead: 0,
  subject: 'how did you ask for your last raise?',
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
  it('writes a subject that opens with the name, filled in after the model', async () => {
    const { agent, llm } = setup();
    const copy = await agent.write(req());
    expect(copy).toMatchObject({
      subject: 'Maria, how did you ask for your last raise?',
      preheader: 'Five people have already shared what worked',
      lead: 0,
      angle: 'question',
      source: 'agent',
    });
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

  it('offers a welcome-back angle to lapsed members and a replies angle when people answered them', () => {
    const { agent } = setup();
    expect(agent.angles('lapsed', 2, 's')).toEqual(expect.arrayContaining(['replies', 'comeback']));
    expect(agent.angles('active', 0, 's')).not.toContain('comeback');
    expect(agent.angles('active', 0, 's')).toHaveLength(4);
  });

  it('drops drafts that break the rules and keeps the best survivor', async () => {
    const { agent } = setup({
      reply: {
        candidates: [
          draft({ subject: 'ok' }), // too short
          draft({ subject: 'URGENT: read this now' }),
          draft({ subject: '12 people answered this' }), // invented number
          draft({ subject: 'our AI picked this for you' }),
          draft({ subject: '"a raise for everyone" is trending' }), // misquote
          draft({ subject: 'this is wild 🔥' }),
          draft({ lead: 7 }),
          draft({ subject: `${'very '.repeat(20)}long` }),
          draft({ angle: 'checkin', lead: 1, subject: 'the night shift crowd is talking for 9h more' }),
        ],
      },
    });
    const copy = await agent.write(req());
    expect(copy.source).toBe('agent');
    expect(copy.subject).toBe('Maria, the night shift crowd is talking for 9h more');
    expect(copy.lead).toBe(1);
  });

  it('puts the real name first even when the model opens with a name or placeholder of its own', () => {
    const { agent } = setup();
    // Seen from the live 8B model: it invented a name.
    expect(agent.review(draft({ subject: ' Drew, old raise stories never get old' }), req())!.subject).toBe(
      'Maria, old raise stories never get old',
    );
    expect(agent.review(draft({ subject: '{name}, Raise talk is getting honest' }), req())!.subject).toBe('Maria, raise talk is getting honest');
    expect(agent.review(draft({ subject: '"Asking for a raise" is getting answers' }), req())!.subject).toBe(
      'Maria, "Asking for a raise" is getting answers',
    );
  });

  it('drops vague subjects and lines that reveal what it knows about the reader', () => {
    // These came from the live model.
    const { agent } = setup();
    expect(agent.review(draft({ subject: 'slow starts' }), req())).toBeNull();
    expect(agent.review(draft({ subject: 'raise review' }), req())).toBeNull();
    expect(agent.review(draft({ preheader: '...five people weighed in' }), req())!.preheader).toBe('Five people weighed in');
    expect(agent.review(draft({ subject: 'as someone who leads, a raise question' }), req())).toBeNull();
    expect(agent.review(draft({ preheader: "you're back, and it's time for that raise" }), req())).toBeNull();
    expect(agent.review(draft({ preheader: 'related to your work' }), req())).toBeNull();
  });

  it('tries a second draft before falling back', async () => {
    const { agent, llm } = setup();
    (llm.json as jest.Mock)
      .mockRejectedValueOnce(new Error('The model did not return JSON'))
      .mockResolvedValueOnce({ candidates: [draft()] });
    expect((await agent.write(req())).source).toBe('agent');
    expect(llm.json).toHaveBeenCalledTimes(2);
  });

  it('may name AI when the item itself is about it', () => {
    const { agent } = setup();
    const r = req({ items: [{ kind: 'topic', text: 'Is AI changing your job?', forum: null, replies: 3 }] });
    expect(agent.review(draft({ subject: 'is AI changing how people work?' }), r)).not.toBeNull();
  });

  it("won't reuse a recent subject and prefers lines unlike the member's last ones", async () => {
    const recent = ['Maria, how did you ask for your last raise?'];
    const { agent } = setup({
      reply: {
        candidates: [
          draft(), // identical to a recent subject
          draft({ angle: 'headline', subject: 'how did you ask for a raise?' }),
          draft({ angle: 'take', subject: 'a review went well. Now what?' }),
        ],
      },
    });
    const copy = await agent.write(req({ recentSubjects: recent }));
    expect(copy.subject).toBe('Maria, a review went well. Now what?');
    expect(overlap('Maria, how did you ask for a raise?', recent[0])).toBeGreaterThan(0.5);
  });

  it('steers members on the same day away from the same line', async () => {
    const both = {
      candidates: [
        draft({ angle: 'headline', subject: 'people are comparing raise stories' }),
        draft({ angle: 'take', subject: 'would you have pushed for a bigger raise?' }),
      ],
    };
    const { agent } = setup({ reply: both });
    const first = await agent.write(req({ seed: 'u1:2026-12-05' }));
    const second = await agent.write(req({ userId: 'u2', name: 'Sam', seed: 'u2:2026-12-05' }));
    expect(first.subject.replace('Maria', '')).not.toBe(second.subject.replace('Sam', ''));
  });

  it('falls back to the template when vLLM fails, nothing passes, or it is switched off', async () => {
    expect(await setup({ fail: true }).agent.write(req())).toEqual({
      subject: req().fallback, angle: 'template', source: 'template',
    });
    expect((await setup({ reply: { candidates: [draft({ subject: 'no name' })] } }).agent.write(req())).source).toBe('template');
    const off = setup({ env: { DIGEST_COPYWRITER: 'off' } });
    expect((await off.agent.write(req())).source).toBe('template');
    expect(off.llm.json).not.toHaveBeenCalled();
  });
});
