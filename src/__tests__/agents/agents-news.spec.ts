jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));

import { getPool } from '../../database/pg-client';
import {
  AgentsNewsService,
  collectHeadlines,
  parseFeed,
  rankThemes,
  sameStory,
} from '../../modules/agents/agents-news.service';
import { NEWS_SOURCES, NewsSource } from '../../modules/agents/news-sources';
import { AGENTS_DEFAULTS, checkAgentsSettings } from '../../modules/agents/agents-settings';
import { NEWS_MODES, NewsMode, feedPrompt, forumPrompt, newsBrief, newsThemesPrompt, nookPrompt, pickNewsMode, pickThemes } from '../../modules/agents/agents-prompts';

const NOW = Date.parse('2026-12-04T10:30:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600000).toUTCString();

const RSS = `<?xml version="1.0"?><rss><channel><title>Feed</title>
<item><title><![CDATA[Layoffs hit <b>tech</b> &amp; retail]]></title><link>https://x.test/a?x=1&amp;y=2</link>
  <pubDate>${hoursAgo(2)}</pubDate><description>&lt;p&gt;Thousands of jobs&#39; cut&lt;/p&gt;</description></item>
<item><title>Old story</title><link>https://x.test/b</link><pubDate>${hoursAgo(80)}</pubDate></item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
<entry><title type="html">RTO mandates spread</title><link rel="alternate" href="https://y.test/1"/>
  <updated>${new Date(NOW - 3600000).toISOString()}</updated><summary>Offices fill up</summary></entry></feed>`;

const source = (over: Partial<NewsSource> = {}): NewsSource => ({
  id: 's', name: 'Source', url: 'https://s.test', category: 'work', lean: 'center', ...over,
});
const item = (title: string, hours: number) => ({ title, link: 'l', description: '', publishedAt: NOW - hours * 3600000 });

describe('News sources', () => {
  it('has the 50 sources: 48 publishers plus Google News searches, all https, none from LinkedIn', () => {
    const publishers = NEWS_SOURCES.filter((s) => !s.id.startsWith('gn-'));
    expect(publishers).toHaveLength(48);
    expect(NEWS_SOURCES.length - publishers.length).toBeGreaterThanOrEqual(8);
    expect(new Set(NEWS_SOURCES.map((s) => s.id)).size).toBe(NEWS_SOURCES.length);
    for (const s of NEWS_SOURCES) {
      expect(s.url).toMatch(/^https:\/\//);
      expect(s.url).not.toMatch(/linkedin/i);
    }
    // Coverage across the spectrum.
    const leans = new Set(NEWS_SOURCES.map((s) => s.lean));
    for (const l of ['left', 'center', 'right', 'libertarian']) expect(leans).toContain(l);
  });
});

describe('parseFeed', () => {
  it('reads RSS with CDATA, markup and entities', () => {
    const [a, b] = parseFeed(RSS);
    expect(a.title).toBe('Layoffs hit tech & retail');
    expect(a.link).toBe('https://x.test/a?x=1&y=2');
    expect(a.description).toBe("Thousands of jobs' cut");
    expect(a.publishedAt).toBe(Date.parse(hoursAgo(2)));
    expect(b.title).toBe('Old story');
  });

  it('reads Atom entries', () => {
    expect(parseFeed(ATOM)).toEqual([
      { title: 'RTO mandates spread', link: 'https://y.test/1', description: 'Offices fill up', publishedAt: NOW - 3600000 },
    ]);
  });

  it('returns nothing for a page that is not a feed', () => {
    expect(parseFeed('<html><body>Just a moment...</body></html>')).toEqual([]);
  });
});

describe('collectHeadlines', () => {
  it('keeps fresh items, a few per source, without repeats, spread across sources', () => {
    const many = Array.from({ length: 10 }, (_, i) => item(`Story ${i}`, i + 1));
    const out = collectHeadlines(
      [
        { source: source({ name: 'A' }), items: [...many, item('Ancient', 72)] },
        { source: source({ name: 'B', lean: 'right' }), items: [item('Story 0 - Some Paper', 1), item('Fresh B', 3)] },
      ],
      NOW,
    );
    expect(out.filter((h) => h.source === 'A')).toHaveLength(4);
    expect(out.map((h) => h.title)).not.toContain('Ancient');
    // "Story 0 - Some Paper" is the same story as A's "Story 0" (Google News adds the publisher).
    expect(out.filter((h) => h.source === 'B').map((h) => h.title)).toEqual(['Fresh B']);
    // Round-robin: B's first item comes right after A's first.
    expect(out.slice(0, 2).map((h) => h.source)).toEqual(['A', 'B']);
  });

  it('lets a rarely-updated source reach further back', () => {
    const out = collectHeadlines([{ source: source({ freshDays: 30 }), items: [item('Microaggressions at work', 24 * 10)] }], NOW);
    expect(out).toHaveLength(1);
  });
});

describe('rankThemes', () => {
  const headlines = [
    { source: 'Left One', lean: 'left', category: 'work', title: 'a', description: '' },
    { source: 'Right One', lean: 'right', category: 'work', title: 'b', description: '' },
    { source: 'Center One', lean: 'center', category: 'work', title: 'c', description: '' },
    { source: 'Left Two', lean: 'left', category: 'work', title: 'd', description: '' },
    { source: 'Left Three', lean: 'center-left', category: 'work', title: 'e', description: '' },
  ];

  it('ranks stories reported across the spectrum above one-sided ones', () => {
    const out = rankThemes(
      [
        { title: 'One-sided', category: 'politics', summary: 's', angle: 'q?', headlines: [0, 3, 4] },
        { title: 'Across the aisle', category: 'work', summary: 's', angle: 'q?', headlines: [0, 1, 2] },
      ],
      headlines,
    );
    expect(out.map((t) => [t.rank, t.title])).toEqual([[1, 'Across the aisle'], [2, 'One-sided']]);
    expect(out[0].sources).toEqual(['Left One', 'Right One', 'Center One']);
  });

  it('drops invalid indexes and themes without sources, and fixes unknown categories', () => {
    const out = rankThemes(
      [
        { title: 'Ghost', category: 'work', summary: 's', angle: 'q?', headlines: [99] },
        { title: 'Real', category: 'celebrity', summary: 's', angle: 'q?', headlines: [1, 1, 42] },
        { title: '', category: 'work', angle: 'q?', headlines: [0] },
      ],
      headlines,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ title: 'Real', category: 'general', sourceCount: 1 });
  });
});

describe('AgentsNewsService', () => {
  const fetchMock = jest.fn();
  let queries: { sql: string; params: any[] }[];

  beforeEach(() => {
    queries = [];
    const client = {
      query: jest.fn(async (sql: string, params: any[] = []) => { queries.push({ sql, params }); return { rows: [] }; }),
      release: jest.fn(),
    };
    (getPool as jest.Mock).mockReturnValue({ connect: jest.fn().mockResolvedValue(client), query: client.query });
    (global as any).fetch = fetchMock;
    fetchMock.mockReset();
  });

  it('reads every feed, skips the ones that fail, and replaces the day’s themes', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('npr.org/1001')) return { ok: false, status: 403, text: async () => '' };
      if (url.includes('bbci')) throw new Error('timeout');
      const n = Math.abs([...url].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 0));
      const now = new Date().toUTCString();
      return { ok: true, status: 200, text: async () => `<rss><item><title>Story ${n}</title><pubDate>${now}</pubDate></item></rss>` };
    });
    const llm = { json: jest.fn().mockResolvedValue({ themes: [{ title: 'Layoffs', category: 'work', summary: 's', angle: 'How secure is your job?', headlines: [0, 1, 2] }] }) };
    const svc = new AgentsNewsService(llm as any);
    const result = await svc.refresh();

    expect(fetchMock).toHaveBeenCalledTimes(NEWS_SOURCES.length);
    expect(result.failed).toEqual(expect.arrayContaining([expect.stringContaining('HTTP 403'), expect.stringContaining('timeout')]));
    expect(result.feeds).toBe(NEWS_SOURCES.length - 3); // NPR News, BBC US, BBC Business
    expect(llm.json.mock.calls[0][2]).toMatchObject({ prefer: 'together' });
    const sqls = queries.map((q) => q.sql.trim().split(/\s+/).slice(0, 3).join(' '));
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[1]).toBe('DELETE FROM agent_news_themes');
    expect(sqls[2]).toBe('INSERT INTO agent_news_themes');
    expect(sqls.at(-1)).toBe('COMMIT');
    expect(queries[2].params.slice(1, 4)).toEqual([1, 'Layoffs', 'work']);
  });

  it('keeps yesterday’s themes when there is too little news', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => '<rss></rss>' });
    const llm = { json: jest.fn() };
    await expect(new AgentsNewsService(llm as any).refresh()).rejects.toThrow(/fresh headlines/);
    expect(llm.json).not.toHaveBeenCalled();
    expect(queries).toHaveLength(0);
  });

  describe('assign', () => {
    const themes = [
      { rank: 1, title: 'Layoffs', category: 'work', summary: 'Hiring slowed.', angle: 'How secure is your job?', sourceCount: 6 },
      { rank: 2, title: 'Election fight', category: 'politics', summary: 'Congress argues.', angle: 'Talking politics at work?', sourceCount: 5 },
      { rank: 3, title: 'H-1B audits', category: 'immigration', summary: 'Visa checks.', angle: 'Visa worries?', sourceCount: 3 },
      { rank: 4, title: 'Campus burnout', category: 'students', summary: 'Students stretched.', angle: 'How are finals going?', sourceCount: 3 },
    ];
    const svc = (uses: Record<string, number> = {}) => {
      const s = new AgentsNewsService({} as any);
      jest.spyOn(s, 'latest').mockResolvedValue(themes as any);
      jest.spyOn(s, 'usesToday').mockResolvedValue(new Map(Object.entries(uses)));
      return s;
    };
    const settings = (news: any = {}) => ({ ...AGENTS_DEFAULTS, news: { ...AGENTS_DEFAULTS.news, ...news } });
    const seeded = (seed: number) => { let x = seed; return () => ((x = (x * 9301 + 49297) % 233280) / 233280); };

    it('defaults to 50% news influence', () => {
      expect(AGENTS_DEFAULTS.news.share).toBe(0.5);
    });

    it('writes about the news at the set share, the same for topics, Nooks and posts', async () => {
      const s = svc();
      for (const [share, lo, hi] of [[0.5, 450, 550], [0, 0, 0], [1, 1000, 1000]] as const) {
        const rng = seeded(7);
        let themed = 0;
        for (let i = 0; i < 1000; i++) if (await s.assign(settings({ share }), rng)) themed++;
        expect(themed).toBeGreaterThanOrEqual(lo);
        expect(themed).toBeLessThanOrEqual(hi);
      }
    });

    it('gives one theme with a way into it, never more than 3 uses of a theme a day', async () => {
      const s = svc({ Layoffs: 3, 'Election fight': 3, 'H-1B audits': 3 });
      for (let i = 0; i < 50; i++) {
        const a = await s.assign(settings({ share: 1 }), seeded(i + 1));
        expect(a!.theme.title).toBe('Campus burnout');
        expect(a!.brief).toContain('Campus burnout');
      }
      expect(await svc({ Layoffs: 3, 'Election fight': 3, 'H-1B audits': 3, 'Campus burnout': 3 }).assign(settings({ share: 1 }), () => 0)).toBeNull();
    });

    it('respects switched-off news and allowed categories', async () => {
      expect(await svc().assign(settings({ enabled: false, share: 1 }), () => 0)).toBeNull();
      for (let i = 0; i < 30; i++) {
        const a = await svc().assign(settings({ share: 1, categories: ['immigration'] }), seeded(i + 1));
        expect(a!.theme.category).toBe('immigration');
      }
    });

    it('matches themes to the person: a student is far likelier to get the campus story', async () => {
      const count = async (context: string) => {
        let n = 0;
        for (let i = 0; i < 400; i++) if ((await svc().assign(settings({ share: 1 }), seeded(i + 3), context))!.theme.title === 'Campus burnout') n++;
        return n;
      };
      expect(await count('student university college campus finals')).toBeGreaterThan(2 * (await count('Accountant')));
    });

    it('spreads the day across themes instead of piling onto the top one', async () => {
      const used = { Layoffs: 2, 'Election fight': 0, 'H-1B audits': 0, 'Campus burnout': 0 };
      let top = 0;
      for (let i = 0; i < 300; i++) if ((await svc(used).assign(settings({ share: 1 }), seeded(i + 5)))!.theme.title === 'Layoffs') top++;
      expect(top).toBeLessThan(60);
    });
  });
});

describe('News prompts', () => {
  const theme = { rank: 1, title: 'RTO mandates', category: 'work', summary: 'More offices want people back.', angle: 'How are commutes going?', sourceCount: 4 };
  const member: any = { username: 'a', jobTitle: '', company: null, country: 'US', isStudent: false };
  const forum = { id: 'f', name: 'Career Growth', description: '', rules: [], space: null, isOtherTopics: false };

  it('briefs the person privately, as their own week, never as news', () => {
    const brief = newsBrief(theme, 'ripple');
    expect(brief).toContain("What is on people's minds this week, and on yours: RTO mandates.");
    expect(brief).toContain(NEWS_MODES.ripple);
    expect(brief).not.toMatch(/optional/i);
    expect(brief).toMatch(/not a reporter/);
    expect(brief).toMatch(/never mention news, headlines, articles, reports or sources/);
    expect(brief).toMatch(/no numbers or statistics/);
    expect(brief).toMatch(/Do not name any real company, brand, politician/);
    expect(brief).not.toMatch(/political side/);
    expect(newsBrief({ ...theme, category: 'politics' }, 'mixed')).toMatch(/do not take a political side/);
  });

  it('rotates how a post connects to the story', () => {
    const seen = new Set<NewsMode>();
    let x = 1;
    for (let i = 0; i < 200; i++) seen.add(pickNewsMode(() => ((x = (x * 9301 + 49297) % 233280) / 233280)));
    expect([...seen].sort()).toEqual(Object.keys(NEWS_MODES).sort());
  });

  it('replaces the usual subject for Nooks and posts, and sits within the forum for topics', () => {
    const brief = newsBrief(theme, 'question');
    const feed = feedPrompt(member, 'v', 'Global', [], undefined, 'money, bills or saving', brief).user;
    expect(feed).toContain('RTO mandates');
    expect(feed).not.toContain('Subject area this time');
    expect(feedPrompt(member, 'v', 'Global', [], undefined, 'money, bills or saving').user).toContain('Subject area this time: money, bills or saving.');
    expect(nookPrompt(member, 'v', 'Global', 4, [], undefined, 'x', brief).user).not.toContain('Subject area this time');
    expect(forumPrompt(member, 'v', forum, 'Global', [], undefined, brief).user).toContain('RTO mandates');
  });

  it('prefers themes that fit the forum', () => {
    const many = [
      { rank: 1, title: 'Election fight', category: 'politics', summary: 'Congress', angle: 'a', sourceCount: 9 },
      { rank: 2, title: 'Pay transparency laws', category: 'work', summary: 'salary ranges in job posts', angle: 'a', sourceCount: 4 },
    ];
    let first = 0;
    for (let i = 0; i < 200; i++) {
      const rng = (() => { let x = i + 1; return () => ((x = (x * 9301 + 49297) % 233280) / 233280); })();
      if (pickThemes(many, rng, 'Salary and pay negotiation', 1)[0].title.startsWith('Pay')) first++;
    }
    expect(first).toBeGreaterThan(100);
  });

  it('asks the News editor to stay neutral and use only the given categories', () => {
    const p = newsThemesPrompt([{ source: 'NPR', lean: 'center-left', category: 'work', title: 'Jobs report', description: '' }], ['work', 'politics']);
    expect(p.system).toMatch(/never take a side/);
    expect(p.user).toContain('[0] NPR (center-left): Jobs report');
    expect(p.user).toContain('one of work, politics');
  });
});

describe('News settings', () => {
  it('accepts valid news settings and refuses bad ones', () => {
    expect(checkAgentsSettings({ news: { share: 0.5, categories: ['work', 'politics'] } }).news).toEqual({
      enabled: true, share: 0.5, categories: ['work', 'politics'],
    });
    expect(() => checkAgentsSettings({ news: { share: 2 } })).toThrow(/between 0 and 1/);
    expect(() => checkAgentsSettings({ news: { categories: ['gossip'] } })).toThrow(/must come from/);
    expect(() => checkAgentsSettings({ news: { volume: 1 } })).toThrow(/Unknown news setting/);
  });
});

describe('No repeated stories within a theme', () => {
  const theme = { rank: 1, title: 'Layoffs Hit Tech', category: 'work', summary: 'Cuts spread.', angle: 'How secure is your job?', sourceCount: 6 };
  const settings = { ...AGENTS_DEFAULTS, news: { ...AGENTS_DEFAULTS.news, share: 1 } };

  it('spots the same story under a reworded theme title', () => {
    expect(sameStory('Layoffs Hit Tech', 'Tech Layoffs Continue')).toBe(true);
    expect(sameStory('November Jobs Report Shock', 'Jobs Report Shows Unexpected Loss')).toBe(true);
    expect(sameStory('Layoffs Hit Tech', 'Supreme Court Vaccine Ruling')).toBe(false);
  });

  it('merges two themes that are really one story', () => {
    const headlines = [0, 1, 2, 3].map((i) => ({ source: `S${i}`, lean: i % 2 ? 'right' : 'left', category: 'work', title: `h${i}`, description: '' }));
    const out = rankThemes(
      [
        { title: 'Tech layoffs', category: 'work', summary: 's', angle: 'a', headlines: [0, 1, 2] },
        { title: 'Layoffs in tech continue', category: 'work', summary: 's', angle: 'a', headlines: [3] },
        { title: 'Hiring freeze', category: 'work', summary: 's', angle: 'a', headlines: [0, 1] },
      ],
      headlines,
    );
    expect(out.map((t) => t.title)).toEqual(['Tech layoffs']);
  });

  it('hands the writer earlier takes and a way in not yet used for this story today', async () => {
    const svc = new AgentsNewsService({} as any);
    jest.spyOn(svc, 'latest').mockResolvedValue([theme] as any);
    jest.spyOn(svc, 'usesToday').mockResolvedValue(new Map([['Layoffs Hit Tech', 2]]));
    (getPool as jest.Mock).mockReturnValue({
      query: jest.fn().mockResolvedValue({
        rows: [
          { news_theme: 'Layoffs Hit Tech', news_mode: 'ripple', preview: 'My brother got laid off.', today: true },
          { news_theme: 'Tech Layoffs Continue', news_mode: 'question', preview: 'Anyone else updating their resume?', today: true },
          { news_theme: 'Supreme Court Vaccine Ruling', news_mode: 'mixed', preview: 'Unrelated story', today: true },
        ],
      }),
    });
    for (let i = 0; i < 40; i++) {
      let x = i + 1;
      const a = (await svc.assign(settings, () => ((x = (x * 9301 + 49297) % 233280) / 233280)))!;
      expect(['mixed', 'overheard', 'passing']).toContain(a.mode);
      expect(a.taken).toEqual(['My brother got laid off.', 'Anyone else updating their resume?']);
      expect(a.brief).toContain('Yours must be a clearly different take');
      expect(a.brief).toContain('- My brother got laid off.');
      expect(a.brief).not.toContain('Unrelated story');
    }
  });

  it('says nothing about other takes when there are none', () => {
    expect(newsBrief(theme, 'ripple')).not.toContain('already posted');
  });
});
