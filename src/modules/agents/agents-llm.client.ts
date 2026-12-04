import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface LlmOptions {
  maxTokens?: number;
  temperature?: number;
  // Preferred provider; the other is tried if it fails.
  prefer?: 'vllm' | 'together';
  // Never send this request to Together (for prompts that carry member data).
  vllmOnly?: boolean;
}

// Text generation for the activity agents: the self-hosted vLLM (free) or Together, each the
// fallback of the other. Agents ask for JSON and get it parsed leniently.
@Injectable()
export class AgentsLlmClient {
  private readonly logger = new Logger(AgentsLlmClient.name);
  private readonly vllmUrl: string;
  private readonly vllmModel: string;
  private readonly cfId: string;
  private readonly cfSecret: string;
  private readonly togetherUrl: string;
  private readonly togetherKey: string;
  private readonly togetherModel: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.vllmUrl = (config.get<string>('VLLM_CHAT_URL') ?? '').replace(/\/+$/, '');
    this.vllmModel =
      config.get<string>('AGENTS_VLLM_MODEL') ??
      config.get<string>('VLLM_COACH_MODEL') ??
      'hugging-quants/Meta-Llama-3.1-8B-Instruct-AWQ-INT4';
    this.cfId = config.get<string>('CF_ACCESS_CLIENT_ID') ?? '';
    this.cfSecret = config.get<string>('CF_ACCESS_CLIENT_SECRET') ?? '';
    this.togetherUrl = (config.get<string>('TOGETHER_BASE_URL') ?? 'https://api.together.xyz/v1').replace(/\/+$/, '');
    this.togetherKey = config.get<string>('TOGETHER_API_KEY') ?? '';
    this.togetherModel =
      config.get<string>('AGENTS_TOGETHER_MODEL') ??
      config.get<string>('TOGETHER_COACH_MODEL') ??
      'meta-llama/Llama-3.3-70B-Instruct-Turbo';
    this.timeoutMs = Number(config.get<string>('AGENTS_LLM_TIMEOUT_MS') ?? 45000);
  }

  // Asks for a JSON object or array; tries the preferred provider, then the other.
  async json<T = any>(system: string, user: string, options: LlmOptions = {}): Promise<T> {
    const order: ('vllm' | 'together')[] =
      options.prefer === 'together' ? ['together', 'vllm'] : ['vllm', 'together'];
    let lastError: unknown;
    for (const provider of order) {
      if (provider === 'vllm' && !this.vllmUrl) continue;
      if (provider === 'together' && (!this.togetherKey || options.vllmOnly)) continue;
      try {
        const text = await this.complete(provider, system, user, options);
        const parsed = parseLenientJson<T>(text);
        if (parsed !== null) return parsed;
        throw new Error('The model did not return JSON');
      } catch (error) {
        lastError = error;
        this.logger.warn(`Agents LLM (${provider}) failed: ${String(error)}`);
      }
    }
    throw new Error(`No LLM could answer: ${String(lastError)}`);
  }

  private async complete(
    provider: 'vllm' | 'together',
    system: string,
    user: string,
    options: LlmOptions,
  ): Promise<string> {
    const together = provider === 'together';
    const url = together
      ? `${this.togetherUrl}/chat/completions`
      : `${this.vllmUrl}/v1/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (together) headers.Authorization = `Bearer ${this.togetherKey}`;
    else {
      headers['CF-Access-Client-Id'] = this.cfId;
      headers['CF-Access-Client-Secret'] = this.cfSecret;
    }
    const body: Record<string, unknown> = {
      model: together ? this.togetherModel : this.vllmModel,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      max_tokens: options.maxTokens ?? 900,
      temperature: options.temperature ?? 0.85,
    };
    if (together) {
      body.response_format = { type: 'json_object' };
      // Hybrid models (DeepSeek-V4.1) think first by default, which eats max_tokens and cuts replies off.
      body.reasoning = { enabled: false };
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`${provider} error ${res.status}`);
        const data: any = await res.json();
        return String(data?.choices?.[0]?.message?.content ?? '').trim();
      } catch (error) {
        lastError = error;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
      }
    }
    throw lastError;
  }
}

// Reads JSON a model wrapped in prose or code fences, or left with trailing commas.
export function parseLenientJson<T = any>(text: string): T | null {
  if (!text) return null;
  let s = text.replace(/```(?:json)?/gi, '').trim();
  const starts = [s.indexOf('{'), s.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const close = s[start] === '{' ? '}' : ']';
  const end = s.lastIndexOf(close);
  if (end <= start) return null;
  s = s.slice(start, end + 1).replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}
