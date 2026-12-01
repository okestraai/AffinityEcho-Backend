import { AgentName } from './agents-settings';

export const AGENTS_QUEUE = 'agents';

// Engagement items one job handles with a single LLM call.
export const ENGAGE_BATCH = 8;

export type ThreadKind = 'topic' | 'nook' | 'post';

export interface AgentJob {
  runId: string;
  agent: AgentName;
  dryRun: boolean;
  manual: boolean;
  // A specific thread to reply in (people dropping into a new Nook).
  target?: { type: ThreadKind; id: string };
}
