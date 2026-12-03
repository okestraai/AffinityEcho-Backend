// Beta activity agents: settings, the day plan, LLM parsing, prompts and the Nook duration rule.
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AGENTS_DEFAULTS,
  checkAgentsSettings,
} from '../../modules/agents/agents-settings';
import { HOUR_WEIGHTS, MANUAL_BATCH, dueShare, jobsDue } from '../../modules/agents/agents-conductor.service';
import { parseLenientJson } from '../../modules/agents/agents-llm.client';
import { idOf } from '../../modules/agents/agents-workers.service';
import { commentPrompt, engagePrompt, forumPrompt, nookPrompt, spaceLine } from '../../modules/agents/agents-prompts';
import { CreateNookDto } from '../../modules/nooks/dto/create-nook.dto';
import { ENGAGE_BATCH } from '../../modules/agents/agents.constants';

const member = {
  id: 'u1', email: 'a+seed1@affinityecho.dev', username: 'dariusp103', country: 'US',
  company: 'Google', isStudent: false, spaces: ['Google'], bio: 'Dad of two.', jobTitle: 'Engineer', interests: [],
};

describe('agents settings', () => {
  it('starts off, with modest quotas', () => {
    expect(AGENTS_DEFAULTS.enabled).toBe(false);
    expect(AGENTS_DEFAULTS.quotas).toEqual({ topics: 30, nooks: 10, posts: 40, comments: 150, engagements: 500, accounts: 12 });
    expect(AGENTS_DEFAULTS.min_space_members).toBe(8);
  });

  it('checks the members-per-space floor', () => {
    expect(checkAgentsSettings({ min_space_members: 10 }).min_space_members).toBe(10);
    expect(() => checkAgentsSettings({ min_space_members: 51 })).toThrow();
    expect(() => checkAgentsSettings({ min_space_members: 2.5 })).toThrow();
  });

  it('accepts valid changes and fills partial objects with defaults', () => {
    const out = checkAgentsSettings({ enabled: true, agents: { nook: false }, quotas: { topics: 5 } });
    expect(out.enabled).toBe(true);
    expect(out.agents).toMatchObject({ nook: false, forum: true });
    expect(out.quotas).toMatchObject({ topics: 5, nooks: 10 });
  });

  it('refuses unknown keys, agents, out-of-range quotas and bad tester ids', () => {
    expect(() => checkAgentsSettings({ colour: 'red' })).toThrow(BadRequestException);
    expect(() => checkAgentsSettings({ agents: { robot: true } })).toThrow(BadRequestException);
    expect(() => checkAgentsSettings({ quotas: { topics: 501 } })).toThrow(BadRequestException);
    expect(() => checkAgentsSettings({ quotas: { topics: 1.5 } })).toThrow(BadRequestException);
    expect(() => checkAgentsSettings({ tester_user_ids: ['not-a-uuid'] })).toThrow(BadRequestException);
    expect(() => checkAgentsSettings({ llm: 'gpt' })).toThrow(BadRequestException);
  });
});

describe('the day plan', () => {
  it('spreads a day over 24 UTC hours, all of it due by the last hour', () => {
    expect(HOUR_WEIGHTS).toHaveLength(24);
    expect(dueShare(23)).toBeCloseTo(1);
    expect(dueShare(3)).toBeLessThan(dueShare(20));
  });

  it('queues only what is still due, and batches engagement', () => {
    expect(jobsDue('forum', 30, 23, 0)).toBe(30);
    expect(jobsDue('forum', 30, 23, 30)).toBe(0);
    expect(jobsDue('forum', 30, 23, 40)).toBe(0);
    expect(jobsDue('engagement', 500, 23, 0)).toBe(Math.ceil(500 / ENGAGE_BATCH));
  });

  it('keeps a manual run small', () => {
    expect(Object.values(MANUAL_BATCH).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(25);
  });
});

describe('reading model output', () => {
  it('reads JSON wrapped in fences or prose, with trailing commas', () => {
    expect(parseLenientJson('```json\n{"a": 1,}\n```')).toEqual({ a: 1 });
    expect(parseLenientJson('Sure! {"title": "x", "tags": ["a",],} hope this helps')).toEqual({ title: 'x', tags: ['a'] });
    expect(parseLenientJson('no json here')).toBeNull();
  });

  it('finds the id of what an API call created, whatever its shape', () => {
    expect(idOf({ id: 'a' })).toBe('a');
    expect(idOf({ topic: { id: 'b' } })).toBe('b');
    expect(idOf({ data: { id: 'c' } })).toBe('c');
    expect(idOf(null)).toBeNull();
  });
});

describe('prompts carry the context', () => {
  const forum = { id: 'f1', name: 'Career Growth', description: 'Growing at work', rules: ['Be kind'], space: 'Google', isOtherTopics: false };

  it('describes the space each piece is written for', () => {
    expect(spaceLine(null, false)).toContain('Global');
    expect(spaceLine('Students', true)).toContain('Students');
    expect(spaceLine('Google', false)).toContain('Google');
  });

  it('gives the forum agent the forum, rules, space and recent titles to avoid', () => {
    const p = forumPrompt(member, 'Warm and brief.', forum, spaceLine('Google', false), ['Asking for a raise']);
    expect(p.user).toContain('Career Growth');
    expect(p.user).toContain('Be kind');
    expect(p.user).toContain('Google company space');
    expect(p.user).toContain('Asking for a raise');
    expect(p.user).toContain('Warm and brief.');
  });

  it('tells the Nook agent how long the room lasts', () => {
    expect(nookPrompt(member, 'v', 'Global', 5, []).user).toContain('5 hours');
  });

  it('gives the conversation agent the main message and every earlier reply', () => {
    const thread = {
      type: 'topic' as const, id: 't1', authorId: 'u2', title: 'Burnout', content: 'I am exhausted', space: null, where: 'forum "Wellbeing"',
      comments: [{ id: 'c1', userId: 'u3', username: 'sam', content: 'Take a walk', parentId: null }],
    };
    const p = commentPrompt(member, 'v', thread);
    expect(p.user).toContain('I am exhausted');
    expect(p.user).toContain('[0] sam: Take a walk');
  });

  it('limits the engagement agent to the reactions each item allows', () => {
    const p = engagePrompt(member, 'v', [{ kind: 'topic_comment', text: 'Try therapy' }]);
    expect(p.user).toContain('reactions allowed: helpful, supportive');
  });
});

describe('Nook duration', () => {
  const base = { title: 'Tonight', description: 'Anyone up?', urgency: 'low', scope: 'global' };

  it('accepts 1 to 24 hours and nothing beyond', async () => {
    for (const hours of [1, 12, 24]) {
      expect(await validate(plainToInstance(CreateNookDto, { ...base, expiresInHours: hours }))).toHaveLength(0);
    }
    for (const hours of [0, 25, 2.5]) {
      const errors = await validate(plainToInstance(CreateNookDto, { ...base, expiresInHours: hours }));
      expect(errors.some((e) => e.property === 'expiresInHours')).toBe(true);
    }
  });
});
