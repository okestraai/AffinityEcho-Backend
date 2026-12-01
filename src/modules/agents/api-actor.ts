import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';

// A test account the agents act as.
export interface Persona {
  id: string;
  email: string;
  username: string;
  country: string | null;
}

export class ApiActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// Calls this server's own public API as a persona, exactly like the app does: same guards,
// validation, rate limits, moderation, notifications and geofencing.
@Injectable()
export class ApiActor {
  private readonly jwt: JwtService;
  private readonly base: string;

  constructor(config: ConfigService) {
    this.jwt = new JwtService({ secret: config.get<string>('JWT_SECRET') });
    const port = config.get<string>('PORT') ?? '3000';
    this.base = (config.get<string>('AGENTS_API_BASE') ?? `http://127.0.0.1:${port}/api/v1`).replace(/\/+$/, '');
  }

  // A short-lived token, the same shape the login flow issues.
  tokenFor(persona: Persona): string {
    return this.jwt.sign({ sub: persona.id, email: persona.email }, { expiresIn: '1h' });
  }

  async call<T = any>(
    persona: Persona,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.tokenFor(persona)}`,
      'Content-Type': 'application/json',
      'User-Agent': 'AffinityEcho-BetaAgents/1.0',
    };
    // The member's country, as Cloudflare would report it for their requests.
    if (persona.country) headers['cf-ipcountry'] = persona.country;
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    let payload: any = null;
    try {
      payload = await res.json();
    } catch {
      /* empty body */
    }
    if (!res.ok) {
      const message = Array.isArray(payload?.message)
        ? payload.message.join('; ')
        : payload?.message ?? res.statusText;
      throw new ApiActionError(res.status, String(message));
    }
    // Responses are wrapped as { success, data }.
    return (payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload) as T;
  }
}
