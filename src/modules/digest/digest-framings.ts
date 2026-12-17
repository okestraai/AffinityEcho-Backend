// How a digest subject frames its topic: "<name>, <framing around the topic>". The framing says the
// email is about conversations on AffinityEcho; the topic says which one. Code picks the framing (so it
// is always true and rotates); the Copywriter agent, or the item's own title, supplies the topic.

export const SUBJECT_MAX = 78;

export type MemberStage = 'new' | 'active' | 'lapsed' | 'dormant';

export interface FramingContext {
  kind: 'topic' | 'post' | 'nook';
  // Replies on the lead item.
  replies: number;
  closesIn?: string;
  // Replies or reactions to the member's own posts.
  newReplies: number;
  period: 'daily' | 'weekly';
  stage?: MemberStage;
}

interface Framing {
  key: string;
  text: (t: string, c: FramingContext) => string;
  when: (c: FramingContext) => boolean;
  // Fits this member's situation. "always": news about them, so it goes first whenever it hasn't been
  // used lately. "lean": a head start that gives way once another member got it today.
  priority?: 'always' | 'lean';
}

const daily = (c: FramingContext) => c.period === 'daily';

export const FRAMINGS: Framing[] = [
  { key: 'replies', priority: 'always', when: (c) => c.newReplies > 0, text: (t) => `you have replies, plus a talk on ${t}` },
  { key: 'nook', priority: 'lean', when: (c) => c.kind === 'nook' && !!c.closesIn, text: (t, c) => `a Nook on ${t} is open for ${c.closesIn}` },
  { key: 'comeback', priority: 'lean', when: (c) => c.stage === 'lapsed' || c.stage === 'dormant', text: (t) => `what members are discussing: ${t}` },
  { key: 'week', priority: 'lean', when: (c) => c.period === 'weekly', text: (t) => `this week's top conversation: ${t}` },
  { key: 'talking', when: () => true, text: (t) => `members are talking about ${t}` },
  { key: 'weighing', when: () => true, text: (t) => `the community is weighing in on ${t}` },
  { key: 'stories', when: (c) => c.kind !== 'nook', text: (t) => `people are sharing stories about ${t}` },
  { key: 'today', when: daily, text: (t) => `today on AffinityEcho: ${t}` },
  { key: 'new', when: () => true, text: (t) => `new on AffinityEcho: ${t}` },
  { key: 'ask', when: () => true, text: (t) => `what would you say about ${t}?` },
  { key: 'join', when: () => true, text: (t) => `join the conversation on ${t}` },
  // A real count from the item: replies, never "people".
  { key: 'count', when: (c) => c.replies >= 3, text: (t, c) => `${c.replies} replies and counting on ${t}` },
];

const BY_KEY = new Map(FRAMINGS.map((f) => [f.key, f]));
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Recognises a framing in a subject already sent, so no extra column is needed to remember it.
const MATCHERS = FRAMINGS.map((f) => {
  const sample = f.text('\u0000', { kind: 'nook', replies: 0, closesIn: '\u0001', newReplies: 0, period: 'daily' });
  // The topic is anything; the Nook's time and the reply count are a single token.
  const pattern = escape(sample).replace('\u0000', '.+').replace('\u0001', '\\S+').replace(/^0 /, '\\d+ ');
  return { key: f.key, re: new RegExp(`^[^,]*, ${pattern}$`, 'i') };
});

export function framingOf(subject: string): string | null {
  const s = subject.trim();
  return MATCHERS.find((m) => m.re.test(s))?.key ?? null;
}

const hash = (s: string) => {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};

/**
 * Framings to try, best first. Only true ones; none the member got in their recent subjects (unless
 * every one was, then the longest ago); news about them first; then the ones least used today, with a
 * head start for ones that fit their situation; then by member and day.
 */
export function rankFramings(
  ctx: FramingContext,
  seed: string,
  recentSubjects: string[] = [],
  usedToday: Record<string, number> = {},
): string[] {
  const recent = recentSubjects.map(framingOf);
  const eligible = FRAMINGS.filter((f) => f.when(ctx));
  const age = (key: string) => {
    const i = recent.indexOf(key);
    return i === -1 ? Infinity : i; // 0 = yesterday
  };
  return eligible
    .map((f) => ({
      key: f.key,
      fresh: age(f.key) === Infinity,
      age: age(f.key),
      always: f.priority === 'always',
      load: (usedToday[f.key] ?? 0) - (f.priority === 'lean' ? 1 : 0),
      tie: hash(`${seed}:${f.key}`),
    }))
    .sort(
      (a, b) =>
        Number(b.fresh) - Number(a.fresh) ||
        (a.fresh ? Number(b.always) - Number(a.always) : b.age - a.age) ||
        a.load - b.load ||
        a.tie - b.tie,
    )
    .map((f) => f.key);
}

export function compose(name: string, key: string, topic: string, ctx: FramingContext): string {
  const f = BY_KEY.get(key);
  if (!f) throw new Error(`Unknown framing ${key}`);
  return `${name}, ${f.text(topic, ctx)}`;
}

/** Cuts at a word boundary, never mid-word. */
export function clipWords(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space >= max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—]+$/, '')}…`;
}

/**
 * The template subject when the agent can't write one: the item's own title, in quotes, in the
 * first framing that leaves room for enough of it.
 */
export function fallbackSubject(
  name: string,
  title: string,
  ctx: FramingContext,
  seed: string,
  recentSubjects: string[] = [],
): { subject: string; framing: string } {
  const text = title.replace(/\s+/g, ' ').trim().replace(/[.!?…]+$/, '');
  const ranked = rankFramings(ctx, seed, recentSubjects);
  for (const key of ranked) {
    const room = SUBJECT_MAX - compose(name, key, '""', ctx).length;
    if (room >= 24 || room >= text.length) return { subject: compose(name, key, `"${clipWords(text, room)}"`, ctx), framing: key };
  }
  // A very long name: the shortest framing, with what fits.
  const key = [...ranked].sort((a, b) => compose(name, a, '', ctx).length - compose(name, b, '', ctx).length)[0];
  const room = Math.max(12, SUBJECT_MAX - compose(name, key, '""', ctx).length);
  return { subject: compose(name, key, `"${clipWords(text, room)}"`, ctx), framing: key };
}
