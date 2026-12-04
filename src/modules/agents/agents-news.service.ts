import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { getPool } from '../../database/pg-client';
import { AgentsLlmClient } from './agents-llm.client';
import { AgentsSettings, NEWS_CATEGORIES, agentsSettings } from './agents-settings';
import { Headline, NEWS_MODES, NewsMode, NewsTheme, newsBrief, newsThemesPrompt, pickNewsMode, pickThemes } from './agents-prompts';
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
// Most new topics, Nooks and posts one theme gets in a day, so the news touches many stories, not one.
export const MAX_PER_THEME = 3;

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
    // The same story split in two (same headlines, or the same title in other words) keeps only the stronger.
    .filter((x, i, all) =>
      !all.slice(0, i).some((y) => {
        if (sameStory(x.theme.title, y.theme.title)) return true;
        const mine = new Set(x.theme.headlines.map((h) => h.title));
        const shared = y.theme.headlines.filter((h) => mine.has(h.title)).length;
        return mine.size > 0 && shared / mine.size >= 0.5;
      }),
    )
    .slice(0, KEEP_THEMES)
    .map((x, i) => ({ ...x.theme, rank: i + 1 }));
}

// News agent: each morning it reads ~50 public news sources, groups the day's headlines into themes,
// and assigns one to a set share of the forum, Nook and feed agents' new content (the news influence).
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

  /** How many creations used each theme today (titles), so no story takes over the day. */
  async usesToday(): Promise<Map<string, number>> {
    try {
      const { rows } = await getPool().query(
        `SELECT news_theme, count(*)::int AS n FROM agent_actions
          WHERE news_theme IS NOT NULL AND created_at >= date_trunc('day', now())
            AND status = 'done'
          GROUP BY news_theme`,
      );
      return new Map(rows.map((r: any) => [r.news_theme, r.n]));
    } catch {
      return new Map();
    }
  }

  /**
   * Whether this creation is written around one of today's themes. With probability `news.share` it is
   * assigned a theme (balanced by today's use, at most MAX_PER_THEME each, and by fit with the person and
   * place) plus a way of connecting to it; otherwise null and the usual subject rotation applies.
   */
  async assign(
    settings: AgentsSettings,
    rng: () => number = Math.random,
    context = '',
  ): Promise<NewsAssignment | null> {
    const news = settings.news;
    if (!news?.enabled || rng() >= news.share) return null;
    const uses = await this.usesToday();
    const open = (await this.themes()).filter(
      (t) => news.categories.includes(t.category as any) && (uses.get(t.title) ?? 0) < MAX_PER_THEME,
    );
    const [theme] = pickThemes(open, rng, context, 1, (t) => uses.get(t.title) ?? 0);
    if (!theme) return null;
    // Earlier takes on this story (today and the last few days, even under a reworded theme title), so a
    // new post is a different situation, and a way in not yet used for it today.
    const history = await this.takesOn(theme);
    const usedModes = new Set(history.filter((h) => h.today).map((h) => h.mode));
    const fresh = (Object.keys(NEWS_MODES) as NewsMode[]).filter((m) => !usedModes.has(m));
    const mode = fresh.length ? fresh[Math.floor(rng() * fresh.length)] : pickNewsMode(rng);
    const taken = history.map((h) => h.text).filter(Boolean).slice(0, 8);
    return { theme, mode, taken, brief: newsBrief(theme, mode, taken) };
  }

  /** Posts already written around this story in the last 3 days, newest first. */
  async takesOn(theme: NewsTheme): Promise<{ text: string; mode: string | null; today: boolean }[]> {
    try {
      const { rows } = await getPool().query(
        `SELECT news_theme, news_mode, preview, created_at >= date_trunc('day', now()) AS today
           FROM agent_actions
          WHERE news_theme IS NOT NULL AND status = 'done' AND created_at >= now() - interval '3 days'
          ORDER BY created_at DESC LIMIT 200`,
      );
      return rows
        .filter((r: any) => r.news_theme === theme.title || sameStory(r.news_theme, theme.title))
        .map((r: any) => ({ text: String(r.preview ?? ''), mode: r.news_mode ?? null, today: !!r.today }));
    } catch {
      return [];
    }
  }

  /** Actual news influence: themed share of new topics, Nooks and posts, today and over 7 days. */
  async influence() {
    const { rows } = await getPool().query(
      `SELECT count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS total_today,
              count(*) FILTER (WHERE created_at >= date_trunc('day', now()) AND news_theme IS NOT NULL)::int AS themed_today,
              count(*)::int AS total_7d,
              count(*) FILTER (WHERE news_theme IS NOT NULL)::int AS themed_7d
         FROM agent_actions
        WHERE action IN ('create_topic', 'create_nook', 'create_post') AND status = 'done'
          AND created_at >= now() - interval '7 days'`,
    );
    const r: any = rows[0] ?? {};
    return {
      today: { themed: r.themed_today ?? 0, total: r.total_today ?? 0 },
      last7: { themed: r.themed_7d ?? 0, total: r.total_7d ?? 0 },
    };
  }
}

export interface NewsAssignment {
  theme: NewsTheme;
  mode: NewsMode;
  // What others already wrote about this story; the new post must be clearly different.
  taken: string[];
  brief: string;
}

const titleWords = (s: string) =>
  new Set(String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !['and', 'with', 'from', 'over', 'into'].includes(w)));

/** Two theme titles naming the same story ("Layoffs Hit Tech" / "Tech Layoffs Continue"). */
export function sameStory(a: string, b: string): boolean {
  const x = titleWords(a);
  const y = titleWords(b);
  if (!x.size || !y.size) return false;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared >= 2 ? shared / Math.min(x.size, y.size) >= 0.5 : x.size === 1 && y.size === 1 && shared === 1;
}

