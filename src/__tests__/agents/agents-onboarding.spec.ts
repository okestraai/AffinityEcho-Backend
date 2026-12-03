// Onboarding agent: fills company spaces with members and has members join their own space's forums.
import {
  AgentsOnboardingService,
  companySpaces,
  joinTarget,
  spacesShort,
} from '../../modules/agents/agents-onboarding.service';
import { AGENTS_DEFAULTS } from '../../modules/agents/agents-settings';

const forum = (id: string, space: string | null, name = id) => ({ id, name, description: '', rules: [], space, isOtherTopics: false });
const member = (id: string, spaces: string[]) => ({
  id, email: `${id}+seed1@x.dev`, username: id, country: 'US', company: spaces[0] ?? null, isStudent: spaces.includes('Students'),
  spaces, bio: '', jobTitle: '', interests: [],
});
const FORUMS = [
  forum('g1', null),
  forum('s1', 'Students'),
  ...['a', 'b', 'c', 'd', 'e', 'f'].map((x) => forum(`goog-${x}`, 'Google')),
  ...['a', 'b', 'c', 'd', 'e', 'f'].map((x) => forum(`stap-${x}`, 'Staples Canada')),
  forum('oth-a', 'Others'),
];

describe('onboarding helpers', () => {
  it('lists company spaces, Others included, Students left to its own path', () => {
    expect(companySpaces(FORUMS as any).sort()).toEqual(['Google', 'Others', 'Staples Canada']);
  });

  it('finds the spaces short of members, emptiest first', () => {
    const cast = [member('a', ['Google']), member('b', ['Google']), member('c', ['Others'])] as any;
    expect(spacesShort(['Google', 'Staples Canada', 'Others'], cast, 2)).toEqual([
      { space: 'Staples Canada', members: 0 },
      { space: 'Others', members: 1 },
    ]);
    expect(spacesShort(['Google'], cast, 0)).toEqual([]);
  });

  it('has each member join 3 to all of their forums, the same number every time', () => {
    for (const id of ['a', 'bb', 'ccc', '9f1e', 'x-y-z']) {
      const n = joinTarget(id, 6);
      expect(n).toBeGreaterThanOrEqual(3);
      expect(n).toBeLessThanOrEqual(6);
      expect(joinTarget(id, 6)).toBe(n);
    }
    expect(joinTarget('a', 2)).toBe(2);
  });
});

describe('AgentsOnboardingService', () => {
  let context: any;
  let llm: any;
  let api: any;
  let companies: any;
  let logs: any[];
  const log = jest.fn(async (_job: any, m: any, action: string, entry: any) => logs.push({ who: m?.id ?? null, action, ...entry }));
  const job = (extra: any = {}) => ({ runId: 'r1', agent: 'onboarding' as const, dryRun: false, manual: false, ...extra });
  const build = () => {
    const s = new AgentsOnboardingService(context, llm, api, companies, { encrypt: (v: string) => `enc:${v}` } as any);
    s.rng = () => 0.4;
    jest.spyOn(s as any, 'pause').mockResolvedValue(undefined);
    return s;
  };

  beforeEach(() => {
    logs = [];
    log.mockClear();
    context = {
      forums: jest.fn().mockResolvedValue(FORUMS),
      loadCast: jest.fn().mockResolvedValue([member('a', ['Google']), member('b', ['Google']), member('o', ['Others'])]),
      canSee: (m: any, space: string | null) => !space || m.spaces.some((s: string) => s.toLowerCase() === space.toLowerCase()),
      memberships: jest.fn().mockResolvedValue(new Map([['b', new Set(['goog-a', 'goog-b', 'goog-c', 'goog-d', 'goog-e', 'goog-f'])]])),
      forgetCast: jest.fn(),
    };
    llm = { json: jest.fn().mockResolvedValue({ first_name: 'Dana', last_name: 'Ruiz', handle: 'danar', bio: 'Hi.', job_title: 'Store lead', location: 'Austin, TX', skills: [] }) };
    api = { call: jest.fn().mockResolvedValue({}) };
    companies = { resolve: jest.fn(async (name: string) => ({ name, columns: { company_encrypted: `enc:${name}`, company_type: 'static', company_key: null } })) };
  });

  it('plans a member for the emptiest space in a dry run, without writing anything', async () => {
    await build().run(job({ dryRun: true }), { ...AGENTS_DEFAULTS, min_space_members: 2 }, log);
    const created = logs.find((l) => l.action === 'create_account');
    expect(created).toMatchObject({ status: 'dry_run', preview: expect.stringContaining('joins Staples Canada') });
    expect(companies.resolve).toHaveBeenCalledWith('Staples Canada');
    expect(api.call).not.toHaveBeenCalled();
    expect(logs.filter((l) => l.action === 'join_forum').every((l) => l.status === 'dry_run')).toBe(true);
  });

  it('never puts a member in a space their company would not land in', async () => {
    context.loadCast.mockResolvedValue([member('a', ['Google']), member('s', ['Staples Canada'])]);
    llm.json.mockResolvedValue({ first_name: 'Sam', last_name: 'Lee', handle: 'saml', company: 'Google' });
    await build().run(job({ dryRun: true }), { ...AGENTS_DEFAULTS, min_space_members: 1 }, log);
    expect(logs.find((l) => l.action === 'create_account')).toMatchObject({ status: 'skipped' });
  });

  it('adds no one when every space has enough members', async () => {
    context.loadCast.mockResolvedValue([member('a', ['Google']), member('s', ['Staples Canada']), member('o', ['Others'])]);
    await build().run(job(), { ...AGENTS_DEFAULTS, min_space_members: 1 }, log);
    expect(llm.json).not.toHaveBeenCalled();
    expect(logs.some((l) => l.action === 'create_account')).toBe(false);
  });

  it('has members join only forums in their own spaces, through the API, one or two at a time', async () => {
    await build().run(job(), { ...AGENTS_DEFAULTS, min_space_members: 0 }, log);
    const joins = api.call.mock.calls;
    expect(joins.length).toBeGreaterThan(0);
    for (const [who, method, path] of joins) {
      expect(method).toBe('POST');
      const id = path.match(/^\/forum\/(.+)\/join$/)[1];
      const f = FORUMS.find((x) => x.id === id)!;
      expect(who.spaces.map((s: string) => s.toLowerCase())).toContain(f.space!.toLowerCase());
    }
    const byA = joins.filter((c: any[]) => c[0].id === 'a').length;
    expect(byA).toBeGreaterThanOrEqual(1);
    expect(byA).toBeLessThanOrEqual(2);
    // b has already joined every Google forum.
    expect(joins.some((c: any[]) => c[0].id === 'b')).toBe(false);
    expect(logs.filter((l) => l.action === 'join_forum').every((l) => l.status === 'done')).toBe(true);
  });
});
