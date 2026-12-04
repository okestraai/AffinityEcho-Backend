import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { getPool } from '../../database/pg-client';
import { AgentsLlmClient } from './agents-llm.client';
import { AgentsSettings, NEWS_CATEGORIES, agentsSettings } from './agents-settings';
import { Headline, NewsTheme, newsThemesPrompt, pickThemes, trendingBlock } from './agents-prompts';
import { NEWS_SOURCES, NewsSource } from './news-sources';

export interface FeedItem {
  title: string;
  link: string;
  description: string;
  publishedAt: number | null;
}

const FRESH_MS = 48 * 60 * 60 * 1000;
const PER_SOURCE = 4;
const MAX_HEADLINES = 140;
const KEEP_THEMES = 12;
const FETCH_TIMEOUT_MS = 15_000;
const CONCURRENCY = 6;
const CACHE_MS = 10 * 60 * 1000;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Plain text from a feed field: CDATA unwrapped, tags stripped, entities decoded, whitespace folded. */
export function feedText(raw: string | undefined): string {
  if (!raw) return '';
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // Escaped HTML inside descriptions: decode once, then strip the tags it produces.
  for (let pass = 0; pass < 2; pass++) {
    s = s
      .replace(/<[^>]*>/g, ' ')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
      .replace(/&([a-z]+|#39);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
  }
  return s.replace(/\s+/g, ' ').trim();
}

const field = (block: string, ...tags: string[]): string | undefined => {
  for (const tag of tags) {
    const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
    if (m) return m[1];
  }
  return undefined;
};

/** Reads RSS 2.0 and Atom feeds without a parser dependency: titles, links, dates, short descriptions. */
export function parseFeed(xml: string): FeedItem[] {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  return blocks
    .map((block) => {
      const atomLink = /<link\b[^>]*href="([^"]+)"[^>]*\/?>/i.exec(block)?.[1];
      const link = feedText(field(block, 'link')) || atomLink || feedText(field(block, 'guid'));
      const date = feedText(field(block, 'pubDate', 'published', 'updated', 'dc:date'));
      const at = date ? Date.parse(date) : NaN;
      return {
        title: feedText(field(block, 'title')),
        link: link.replace(/&amp;/g, '&'),
        description: feedText(field(block, 'description', 'summary', 'content')).slice(0, 200),
        publishedAt: Number.isFinite(at) ? at : null,
      };
    })
    .filter((it) => it.title);
}

const normTitle = (t: string) =>
  t
    .toLowerCase()
    .replace(/\s+-\s+[^-]+$/, '') // Google News appends " - Publisher"
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Fresh, de-duplicated headlines, a few per source, spread across sources. */
export function collectHeadlines(
  bySource: { source: NewsSource; items: FeedItem[] }[],
  now = Date.now(),
): Headline[] {
  const seen = new Set<string>();
  const lists = bySource.map(({ source, items }) => {
    const window = source.freshDays ? source.freshDays * 86400000 : FRESH_MS;
    const fresh = items
      .filter((it) => it.publishedAt != null && now - it.publishedAt <= window && it.publishedAt <= now + 3600000)
      .sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
    const out: Headline[] = [];
    for (const it of fresh) {
      if (out.length >= PER_SOURCE) break;
      const key = normTitle(it.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        source: source.name,
        lean: source.lean,
        category: source.category,
        title: it.title.slice(0, 160),
        description: it.description.slice(0, 80),
      });
    }
    return out;
  });
  // Round-robin, so no single source fills the prompt.
  const merged: Headline[] = [];
  for (let i = 0; i < PER_SOURCE && merged.length < MAX_HEADLINES; i++)
    for (const list of lists) if (list[i] && merged.length < MAX_HEADLINES) merged.push(list[i]);
  return merged;
}

const side = (lean: string): 'L' | 'C' | 'R' =>
  lean === 'left' || lean === 'center-left' ? 'L' : lean === 'right' || lean === 'center-right' || lean === 'libertarian' ? 'R' : 'C';

interface DraftTheme {
  title?: string;
  category?: string;
  summary?: string;
  angle?: string;
  headlines?: number[];
}

export interface RankedTheme extends NewsTheme {
  sources: string[];
  headlines: { source: string; title: string }[];
}

/** Checks the model's themes and ranks them: more sources first, and stories covered across leans first. */
export function rankThemes(drafts: DraftTheme[], headlines: Headline[]): RankedTheme[] {
  const clip = (v: unknown, n: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
  return drafts
    .map((d) => {
      const idx = [...new Set((Array.isArray(d?.headlines) ? d.headlines : []).map(Number))].filter(
        (i) => Number.isInteger(i) && i >= 0 && i < headlines.length,
      );
      const items = idx.map((i) => headlines[i]);
      const sources = [...new Set(items.map((h) => h.source))];
      const sides = new Set(items.map((h) => side(h.lean)));
      const category = (NEWS_CATEGORIES as readonly string[]).includes(String(d?.category))
        ? String(d.category)
        : 'general';
      return {
        theme: {
          rank: 0,
          title: clip(d?.title, 90),
          category,
          summary: clip(d?.summary, 240),
          angle: clip(d?.angle, 200),
          sourceCount: sources.length,
          sources,
          headlines: items.map((h) => ({ source: h.source, title: h.title })),
        },
        score: sources.length + 1.5 * (sides.size - 1),
      };
    })
    .filter((x) => x.theme.title && x.theme.angle && x.theme.sourceCount > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, KEEP_THEMES)
    .map((x, i) => ({ ...x.theme, rank: i + 1 }));
}

// News agent: each morning it reads ~50 public news sources, groups the day's headlines into themes,
// and offers a few of them to the forum, Nook and feed agents, which may use one or ignore them.
@Injectable()
export class AgentsNewsService {
  private readonly logger = new Logger(AgentsNewsService.name);
  private running = false;
  private cache: { at: number; themes: NewsTheme[] } | null = null;

  constructor(private readonly llm: AgentsLlmClient) {}

  // 10:30 UTC: early morning in the US, before the agents' busy hours and the 13:00 digest.
  @Cron('0 30 10 * * *')
  async scheduled() {
    const settings = await agentsSettings();
    if (!settings.enabled || !settings.news.enabled) return;
    await this.refresh().catch((err) => this.logger.warn(`News agent failed: ${String(err)}`));
  }

  private async fetchSource(source: NewsSource): Promise<FeedItem[]> {
    const res = await fetch(source.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NewsReader/1.0)' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseFeed(await res.text());
  }

  /** Every source, a few at a time; a failing feed is skipped. */
  async fetchAll(sources: NewsSource[] = NEWS_SOURCES) {
    const results: { source: NewsSource; items: FeedItem[] }[] = [];
    const failed: string[] = [];
    let next = 0;
    const worker = async () => {
      while (next < sources.length) {
        const source = sources[next++];
        try {
          results.push({ source, items: await this.fetchSource(source) });
        } catch (err) {
          failed.push(`${source.name} (${String((err as Error)?.message ?? err)})`);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // Keep the configured order, so the round-robin is stable.
    results.sort((a, b) => sources.indexOf(a.source) - sources.indexOf(b.source));
    return { results, failed };
  }

  /** Reads the news, writes today's themes and returns them. */
  async refresh() {
    if (this.running) throw new Error('The News agent is already running');
    this.running = true;
    try {
      const { results, failed } = await this.fetchAll();
      const headlines = collectHeadlines(results);
      if (headlines.length < 10) throw new Error(`Only ${headlines.length} fresh headlines; keeping yesterday's themes`);

      const { system, user } = newsThemesPrompt(headlines, NEWS_CATEGORIES);
      // Together first: grouping ~140 headlines needs a bigger context and model than the local 8B, and the
      // input is public headlines only (no member data). vLLM remains the fallback.
      const out = await this.llm.json<{ themes?: DraftTheme[] }>(system, user, {
        prefer: 'together',
        maxTokens: 3000,
        temperature: 0.3,
      });
      const themes = rankThemes(out?.themes ?? [], headlines);
      if (!themes.length) throw new Error('The model returned no usable themes');

      const day = new Date().toISOString().slice(0, 10);
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM agent_news_themes WHERE theme_date = $1', [day]);
        for (const t of themes) {
          await client.query(
            `INSERT INTO agent_news_themes (theme_date, rank, title, category, summary, angle, source_count, sources, headlines)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
            [day, t.rank, t.title, t.category, t.summary, t.angle, t.sourceCount, JSON.stringify(t.sources), JSON.stringify(t.headlines)],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
      this.cache = null;
      this.logger.log(
        `News agent: ${themes.length} themes from ${headlines.length} headlines (${results.length}/${NEWS_SOURCES.length} feeds; failed: ${failed.join(', ') || 'none'})`,
      );
      return { day, themes, headlines: headlines.length, feeds: results.length, failed };
    } finally {
      this.running = false;
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Starts a refresh without waiting; false if one is already running. */
  refreshInBackground(): boolean {
    if (this.running) return false;
    this.refresh().catch((err) => this.logger.warn(`News agent failed: ${String(err)}`));
    return true;
  }

  /** The latest themes (today's, or yesterday's before this morning's run). */
  async latest(): Promise<(RankedTheme & { themeDate: string })[]> {
    const { rows } = await getPool().query(
      `SELECT id, theme_date, rank, title, category, summary, angle, source_count, sources, headlines
         FROM agent_news_themes
        WHERE theme_date = (SELECT max(theme_date) FROM agent_news_themes WHERE theme_date >= CURRENT_DATE - 1)
        ORDER BY rank`,
    );
    return rows.map((r: any) => ({
      id: r.id,
      themeDate: new Date(r.theme_date).toISOString().slice(0, 10),
      rank: r.rank,
      title: r.title,
      category: r.category,
      summary: r.summary,
      angle: r.angle,
      sourceCount: r.source_count,
      sources: r.sources ?? [],
      headlines: r.headlines ?? [],
    }));
  }

  private async themes(): Promise<NewsTheme[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.themes;
    try {
      const themes = await this.latest();
      this.cache = { at: Date.now(), themes };
      return themes;
    } catch (err) {
      this.logger.warn(`Could not read news themes: ${String(err)}`);
      return [];
    }
  }

  /**
   * Themes to offer one creation, or none. Only a share of creations get any, so most content keeps the
   * usual subject rotation; Nooks (rooms about right now) get a larger share.
   */
  async offer(
    settings: AgentsSettings,
    kind: 'topic' | 'nook' | 'post',
    rng: () => number = Math.random,
    context = '',
  ): Promise<NewsTheme[]> {
    const news = settings.news;
    if (!news?.enabled) return [];
    const share = Math.min(1, kind === 'nook' ? news.share * 1.5 : news.share);
    if (rng() >= share) return [];
    const allowed = (await this.themes()).filter((t) => news.categories.includes(t.category as any));
    return pickThemes(allowed, rng, context);
  }

  /** The optional prompt block for those themes (empty when there are none). */
  block(themes: NewsTheme[], otherwise?: string): string {
    return trendingBlock(themes, otherwise);
  }
}

