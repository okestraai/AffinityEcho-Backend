import { AgentName } from './agents-settings';

export const AGENTS_QUEUE = 'agents';

// Engagement items one job handles with a single LLM call.
export const ENGAGE_BATCH = 8;

export type ThreadKind = 'topic' | 'nook' | 'post';

const MINUTE = 60 * 1000;

// A "Run now" or "Dry run" is spread over about an hour; new threads land in the first 40 minutes
// so replies can follow inside the hour.
export const MANUAL_WINDOW_MS = 60 * MINUTE;
export const MANUAL_CREATE_WINDOW_MS = 40 * MINUTE;

// A thread has to sit a while before a stranger replies, and replies don't pile on top of each other.
export const MIN_THREAD_AGE_MS = { schedule: 8 * MINUTE, manual: 5 * MINUTE };
export const MIN_REPLY_GAP_MS = 3 * MINUTE;

// Replies a new topic or post lines up, and how far out they may land on a scheduled day.
export const FOLLOW_UP_CAP_MS = 12 * 60 * MINUTE;

export type EngageKind = 'topic' | 'post' | 'nook' | 'nook_message' | 'topic_comment';

// One item a member decided to engage with, carried out later as its own job.
export interface EngageAct {
  memberId: string;
  item: { kind: EngageKind; id: string; authorId: string; text: string };
  reaction: string | null;
  like: boolean;
  bookmark: boolean;
  follow: boolean;
  join: boolean;
}

export interface AgentJob {
  runId: string;
  agent: AgentName;
  dryRun: boolean;
  manual: boolean;
  // A specific thread to reply in (people dropping into a new Nook, replies to a new topic or post).
  target?: { type: ThreadKind; id: string };
  // An engagement decision to carry out (engagement agent, one item per job).
  engage?: EngageAct;
  // Manual runs: when the run's hour is up, so follow-ups land inside it.
  windowEndsAt?: number;
  // How many times a reply was pushed back because the thread was busy.
  deferred?: number;
}
