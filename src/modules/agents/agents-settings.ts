import { BadRequestException } from '@nestjs/common';
import { getPool } from '../../database/pg-client';
import logger from '../../common/utils/logger.util';

// Beta activity agents. Off until an admin turns them on.
export const AGENT_NAMES = ['forum', 'nook', 'feed', 'conversation', 'engagement', 'onboarding'] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

export interface AgentQuotas {
  topics: number;
  nooks: number;
  posts: number;
  comments: number;
  engagements: number;
  // New test accounts the onboarding agent may create per day.
  accounts: number;
}

export interface AgentsSettings {
  enabled: boolean;
  agents: Record<AgentName, boolean>;
  // Platform-wide actions per day.
  quotas: AgentQuotas;
  // Most actions one test account takes in a day.
  max_per_persona: number;
  // The onboarding agent adds accounts to any company space with fewer members than this.
  min_space_members: number;
  // The onboarding agent adds student accounts (at real US universities) until there are this many.
  min_students: number;
  // Company spaces the agents leave alone (the beta is US-based): no accounts, joins or topics there.
  skip_spaces: string[];
  llm: 'vllm' | 'together';
  // Non-seed accounts (internal testers) whose content agents may engage. Frozen at setup, so
  // anyone who signs up later is never engaged.
  tester_user_ids: string[];
  // News agent: today's trending themes, offered to the forum, Nook and feed agents.
  news: NewsSettings;
  // Quality critic: reviews everything agents write before it goes live.
  critic: CriticSettings;
}

export interface CriticSettings {
  enabled: boolean;
  // Lowest "coherent" score (1 to 5) that passes; every other score must be at least 3.
  min_coherent: number;
}

export const NEWS_CATEGORIES = [
  'politics',
  'business',
  'work',
  'immigration',
  'discrimination',
  'identity',
  'law',
  'tech',
  'students',
  'general',
] as const;
export type NewsCategory = (typeof NEWS_CATEGORIES)[number];

export interface NewsSettings {
  enabled: boolean;
  // News influence: share of new topics, Nooks and posts written around one of today's themes (0 to 1).
  share: number;
  // Theme categories the agents may be offered.
  categories: NewsCategory[];
}

export const QUOTA_LIMITS: Record<keyof AgentQuotas, number> = {
  topics: 500,
  nooks: 200,
  posts: 500,
  comments: 2000,
  engagements: 5000,
  accounts: 50,
};

export const AGENTS_DEFAULTS: AgentsSettings = {
  enabled: false,
  agents: { forum: true, nook: true, feed: true, conversation: true, engagement: true, onboarding: true },
  quotas: { topics: 30, nooks: 10, posts: 40, comments: 150, engagements: 500, accounts: 12 },
  max_per_persona: 12,
  min_space_members: 8,
  min_students: 100,
  skip_spaces: ['Memorial University of Newfoundland', 'Staples Canada'],
  llm: 'vllm',
  tester_user_ids: [],
  news: { enabled: true, share: 0.5, categories: [...NEWS_CATEGORIES] },
  critic: { enabled: true, min_coherent: 4 },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const wholeIn = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

// Refuses unknown keys and out-of-range values, so a bad save can't change what agents do.
export function checkAgentsSettings(value: Record<string, unknown>): Partial<AgentsSettings> {
  const out: Partial<AgentsSettings> = {};
  for (const [key, v] of Object.entries(value ?? {})) {
    switch (key) {
      case 'enabled':
        if (typeof v !== 'boolean') throw new BadRequestException('Agents must be on or off');
        out.enabled = v;
        break;
      case 'agents': {
        if (!v || typeof v !== 'object' || Array.isArray(v))
          throw new BadRequestException('agents must list each agent as on or off');
        const agents = { ...AGENTS_DEFAULTS.agents };
        for (const [name, on] of Object.entries(v as Record<string, unknown>)) {
          if (!AGENT_NAMES.includes(name as AgentName) || typeof on !== 'boolean')
            throw new BadRequestException(`Unknown agent or value: ${name}`);
          agents[name as AgentName] = on;
        }
        out.agents = agents;
        break;
      }
      case 'quotas': {
        if (!v || typeof v !== 'object' || Array.isArray(v))
          throw new BadRequestException('quotas must be an object');
        const quotas = { ...AGENTS_DEFAULTS.quotas };
        for (const [name, n] of Object.entries(v as Record<string, unknown>)) {
          const limit = QUOTA_LIMITS[name as keyof AgentQuotas];
          if (limit === undefined) throw new BadRequestException(`Unknown quota: ${name}`);
          if (!wholeIn(n, 0, limit))
            throw new BadRequestException(`${name} must be a whole number from 0 to ${limit}`);
          quotas[name as keyof AgentQuotas] = n as number;
        }
        out.quotas = quotas;
        break;
      }
      case 'max_per_persona':
        if (!wholeIn(v, 1, 100))
          throw new BadRequestException('Actions per account must be a whole number from 1 to 100');
        out.max_per_persona = v as number;
        break;
      case 'min_space_members':
        if (!wholeIn(v, 0, 50))
          throw new BadRequestException('Members per company space must be a whole number from 0 to 50');
        out.min_space_members = v as number;
        break;
      case 'min_students':
        if (!wholeIn(v, 0, 1000))
          throw new BadRequestException('Student members must be a whole number from 0 to 1000');
        out.min_students = v as number;
        break;
      case 'llm':
        if (v !== 'vllm' && v !== 'together')
          throw new BadRequestException('llm must be vllm or together');
        out.llm = v;
        break;
      case 'skip_spaces':
        if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || s.length > 120))
          throw new BadRequestException('skip_spaces must be a list of space names');
        // Blank lines from the admin box are dropped, not refused.
        out.skip_spaces = [...new Set((v as string[]).map((s) => s.trim()).filter(Boolean))];
        break;
      case 'tester_user_ids':
        if (!Array.isArray(v) || v.some((id) => typeof id !== 'string' || !UUID.test(id)))
          throw new BadRequestException('tester_user_ids must be a list of user ids');
        out.tester_user_ids = [...new Set(v as string[])];
        break;
      case 'news': {
        if (!v || typeof v !== 'object' || Array.isArray(v))
          throw new BadRequestException('news must be an object');
        const news = { ...AGENTS_DEFAULTS.news };
        for (const [name, x] of Object.entries(v as Record<string, unknown>)) {
          if (name === 'enabled') {
            if (typeof x !== 'boolean') throw new BadRequestException('news.enabled must be on or off');
            news.enabled = x;
          } else if (name === 'share') {
            if (typeof x !== 'number' || !(x >= 0 && x <= 1))
              throw new BadRequestException('news.share must be between 0 and 1');
            news.share = x;
          } else if (name === 'categories') {
            if (!Array.isArray(x) || x.some((c) => !NEWS_CATEGORIES.includes(c as NewsCategory)))
              throw new BadRequestException(`news.categories must come from: ${NEWS_CATEGORIES.join(', ')}`);
            news.categories = [...new Set(x as NewsCategory[])];
          } else throw new BadRequestException(`Unknown news setting: ${name}`);
        }
        out.news = news;
        break;
      }
      case 'critic': {
        if (!v || typeof v !== 'object' || Array.isArray(v))
          throw new BadRequestException('critic must be an object');
        const critic = { ...AGENTS_DEFAULTS.critic };
        for (const [name, x] of Object.entries(v as Record<string, unknown>)) {
          if (name === 'enabled') {
            if (typeof x !== 'boolean') throw new BadRequestException('critic.enabled must be on or off');
            critic.enabled = x;
          } else if (name === 'min_coherent') {
            if (!wholeIn(x, 3, 5)) throw new BadRequestException('critic.min_coherent must be 3, 4 or 5');
            critic.min_coherent = x as number;
          } else throw new BadRequestException(`Unknown critic setting: ${name}`);
        }
        out.critic = critic;
        break;
      }
      default:
        throw new BadRequestException(`Unknown agents setting: ${key}`);
    }
  }
  return out;
}

// Whether the agents leave this space alone.
export function skipsSpace(settings: Pick<AgentsSettings, 'skip_spaces'>, space: string | null): boolean {
  return !!space && (settings.skip_spaces ?? []).some((s) => s.toLowerCase() === space.toLowerCase());
}

function settle(saved: unknown): AgentsSettings {
  const result: AgentsSettings = structuredClone(AGENTS_DEFAULTS);
  if (!saved || typeof saved !== 'object') return result;
  for (const [key, v] of Object.entries(saved as Record<string, unknown>)) {
    try {
      Object.assign(result, checkAgentsSettings({ [key]: v }));
    } catch {
      /* keep the default */
    }
  }
  return result;
}

const CACHE_MS = 30_000;
let cache: { at: number; value: AgentsSettings } | null = null;
let generation = 0;

// Current settings, read again at most every 30 seconds.
export async function agentsSettings(): Promise<AgentsSettings> {
  if (cache && Date.now() - cache.at <= CACHE_MS) return cache.value;
  const started = generation;
  try {
    const { rows } = await getPool().query(
      "SELECT value FROM system_settings WHERE key = 'agents'",
    );
    const value = settle(rows[0]?.value);
    if (started === generation) cache = { at: Date.now(), value };
    return value;
  } catch (error: any) {
    logger.warn('Could not read agents settings; agents stay off', { error: error?.message });
    return cache?.value ?? structuredClone(AGENTS_DEFAULTS);
  }
}

export function clearAgentsSettingsCache(): void {
  generation += 1;
  cache = null;
}
