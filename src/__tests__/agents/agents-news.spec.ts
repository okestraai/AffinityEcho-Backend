jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));

import { getPool } from '../../database/pg-client';
import {
  AgentsNewsService,
  collectHeadlines,
  parseFeed,
  rankThemes,
} from '../../modules/agents/agents-news.service';
import { NEWS_SOURCES, NewsSource } from '../../modules/agents/news-sources';
import { AGENTS_DEFAULTS, checkAgentsSettings } from '../../modules/agents/agents-settings';
import { feedPrompt, forumPrompt, newsThemesPrompt, pickThemes, trendingBlock } from '../../modules/agents/agents-prompts';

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

  describe('offer', () => {
    const themes = [
      { rank: 1, title: 'Layoffs', category: 'work', summary: '', angle: 'How secure is your job?', sourceCount: 6 },
      { rank: 2, title: 'Election fight', category: 'politics', summary: '', angle: 'Talking politics at work?', sourceCount: 5 },
      { rank: 3, title: 'H-1B audits', category: 'immigration', summary: '', angle: 'Visa worries?', sourceCount: 3 },
    ];
    const svc = () => {
      const s = new AgentsNewsService({} as any);
      jest.spyOn(s, 'latest').mockResolvedValue(themes as any);
      return s;
    };
    const settings = (news: any = {}) => ({ ...AGENTS_DEFAULTS, news: { ...AGENTS_DEFAULTS.news, ...news } });

    it('offers themes to only a share of creations, more for Nooks', async () => {
      const s = svc();
      expect(await s.offer(settings({ share: 0.35 }), 'post', () => 0.4)).toEqual([]);
      expect((await s.offer(settings({ share: 0.35 }), 'nook', () => 0.4)).length).toBe(3); // 0.35 * 1.5
      expect((await s.offer(settings({ share: 0.35 }), 'post', () => 0.1)).length).toBe(3);
    });

    it('offers nothing when switched off, and only allowed categories', async () => {
      const s = svc();
      expect(await s.offer(settings({ enabled: false, share: 1 }), 'post', () => 0)).toEqual([]);
      const out = await s.offer(settings({ share: 1, categories: ['work', 'immigration'] }), 'post', () => 0.5);
      expect(out.map((t) => t.category).sort()).toEqual(['immigration', 'work']);
    });
  });
});

describe('News prompts', () => {
  const themes = [{ rank: 1, title: 'RTO mandates', category: 'work', summary: '', angle: 'How are commutes going?', sourceCount: 4 }];

  it('the themes are optional, personal, and never name real people or companies', () => {
    const block = trendingBlock(themes);
    expect(block).toContain('(optional)');
    expect(block).toContain('[0] RTO mandates: How are commutes going?');
    expect(block).toMatch(/do not name real companies, politicians or other real people/);
    expect(block).toMatch(/no links/);
    expect(block).toMatch(/Otherwise ignore this list/);
    expect(trendingBlock([])).toBe('');
  });

  it('reaches the forum and feed prompts only when offered', () => {
    const member: any = { username: 'a', jobTitle: '', company: null, country: 'US', isStudent: false };
    const forum = { id: 'f', name: 'Career Growth', description: '', rules: [], space: null, isOtherTopics: false };
    expect(forumPrompt(member, 'v', forum, 'Global', []).user).not.toContain('Things people are talking about');
    expect(forumPrompt(member, 'v', forum, 'Global', [], undefined, trendingBlock(themes, "the forum's purpose")).user)
      .toContain("write about the forum's purpose");
    expect(feedPrompt(member, 'v', 'Global', [], undefined, undefined, trendingBlock(themes)).user).toContain('RTO mandates');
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
