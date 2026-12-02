import { CastMember, ForumInfo, Thread, ThreadComment } from './agents-context.service';

// Shared rules for everything the agents write as members of Affinity Echo.
const COMMUNITY = `Affinity Echo is an anonymous community: a safe space for every conversation (life, identity, wellbeing, relationships, family, money, studies and work).
Write as the member described, in first person, like a real person typing on a phone: plain words, no hashtags in the text, at most one emoji, no marketing tone, no headings, no lists.
Sound like a person, not an assistant:
- Never start by addressing someone by their username, and never open by summing up or praising what they wrote.
- Do not always give advice. Often just share your own experience, a specific detail you noticed, or how it landed with you.
- Never use these words or phrases: resonates, resonated, navigate, navigating, journey, delve, "I hear you", "Here's the thing", "That said", "Curious what", "It's okay to", "Remember that", "You've got this", "game-changer".
- Do not use em dashes or en dashes. Use commas or full stops.
- Vary how you start; don't begin with "I" every time.
Never include real names, emails, phone numbers, links or anything that identifies a person or company employee. Never give medical, legal or crisis instructions; if a topic is heavy, respond with care and suggest talking to someone they trust.
Reply with JSON only, no prose around it.`;

export type StyleKind = 'comment' | 'post' | 'topic' | 'nook';

export interface WritingStyle {
  words: [number, number];
  question: boolean;
  tone: string;
  casual: boolean;
}

const LENGTHS: Record<StyleKind, { words: [number, number]; share: number }[]> = {
  comment: [
    { words: [3, 20], share: 0.35 },
    { words: [20, 60], share: 0.45 },
    { words: [60, 120], share: 0.2 },
  ],
  post: [
    { words: [10, 40], share: 0.35 },
    { words: [40, 100], share: 0.45 },
    { words: [100, 180], share: 0.2 },
  ],
  topic: [
    { words: [30, 80], share: 0.3 },
    { words: [80, 160], share: 0.5 },
    { words: [160, 260], share: 0.2 },
  ],
  nook: [
    { words: [25, 60], share: 0.4 },
    { words: [60, 110], share: 0.6 },
  ],
};
const QUESTION_SHARE: Record<StyleKind, number> = { comment: 0.2, post: 0.4, topic: 0.4, nook: 0.4 };
const TONES = ['plainspoken', 'warm', 'wry', 'tired', 'upbeat', 'blunt'];

// Picked in code, not by the model, so lengths, endings and tone actually vary.
export function pickStyle(kind: StyleKind, rng: () => number = Math.random): WritingStyle {
  let r = rng();
  let words = LENGTHS[kind][LENGTHS[kind].length - 1].words;
  for (const bucket of LENGTHS[kind]) {
    if (r < bucket.share) {
      words = bucket.words;
      break;
    }
    r -= bucket.share;
  }
  return {
    words,
    question: rng() < QUESTION_SHARE[kind],
    tone: TONES[Math.floor(rng() * TONES.length)],
    casual: rng() < 0.15,
  };
}

// Subject areas rotated per post or Nook, so the community does not drift onto one theme.
export const SUBJECTS = [
  'family and home life',
  'money, bills or saving',
  'health, sleep or energy',
  'identity, culture or belonging',
  'friendships or dating',
  'a manager, coworker or team moment',
  'career moves, pay or promotion',
  'studying, exams or learning something new',
  'a hobby, sport or creative project',
  'moving, commuting or where you live',
  'a small everyday frustration',
  'faith, values or a hard decision',
];

export function pickSubject(rng: () => number = Math.random): string {
  return SUBJECTS[Math.floor(rng() * SUBJECTS.length)];
}

// What has already been said across the community, which new content must not retell.
export function avoidBlock(recent: string[], heading: string): string {
  const lines = recent.slice(0, 40).map((t) => `- ${t.slice(0, 110)}`);
  return `${heading} Do not retell any of these stories, situations or set-ups, even reworded or from a different person's angle (for example, not another "my kid asked me..." moment if one is listed). Pick something clearly different:
${lines.join('\n') || '- none yet'}`;
}

export function styleLine(style: WritingStyle): string {
  return [
    `Length: ${style.words[0]} to ${style.words[1]} words.`,
    `Tone this time: ${style.tone} (within your usual voice).`,
    style.question
      ? 'You may end with a question if it feels natural.'
      : 'Do not end with a question; end on a statement.',
    style.casual ? 'Write casually: starting in lowercase or using a sentence fragment is fine.' : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// Removes the tells the model slips in anyway: dashes, a leading "@name," and wrapping quotes.
export function humanize(text: string, names: string[] = []): string {
  let t = String(text ?? '').trim();
  t = t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
  t = t.replace(/\s*—\s*/g, ', ').replace(/\s+–\s+/g, ', ');
  const known = names.filter(Boolean).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const lead = new RegExp(`^(?:@[\\w.]+${known.length ? `|@?(?:${known.join('|')})` : ''})\\s*[,:!-]?\\s+`, 'i');
  const stripped = t.replace(lead, '');
  if (stripped !== t && stripped) t = stripped.charAt(0).toUpperCase() + stripped.slice(1);
  return t
    .replace(/,\s*,/g, ',')
    .replace(/\s+,/g, ',')
    .replace(/,\s*([.!?])/g, '$1')
    .replace(/^,\s*/, '')
    .trim();
}

export function spaceLine(space: string | null, isStudents: boolean): string {
  if (!space) return 'Global (everyone on Affinity Echo can read it)';
  if (isStudents) return 'the Students space (only university and college students can read it)';
  return `the ${space} company space (only people who work or worked at ${space} can read it; talk about that workplace naturally without naming real colleagues)`;
}

function persona(member: CastMember, voice: string): string {
  return `You are ${member.username}. ${voice}
Role: ${member.jobTitle || 'not given'}${member.isStudent ? '; also a current student' : ''}. Company space: ${member.company ?? 'none'}. Country: ${member.country ?? 'not given'}.`;
}

export function forumPrompt(
  member: CastMember,
  voice: string,
  forum: ForumInfo,
  where: string,
  recentTitles: string[],
  style: WritingStyle = pickStyle('topic'),
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Start a new discussion topic in the forum "${forum.name}" in ${where}.
Forum purpose: ${forum.description || 'general discussion'}${forum.rules.length ? `\nForum rules: ${forum.rules.join('; ')}` : ''}
${forum.isOtherTopics ? 'This is the "Other topics" forum: pick a subject that fits no other forum and give it a short label (1-3 words).' : ''}
${avoidBlock(recentTitles, 'Already posted recently (this forum first, then the wider community).')}

Vary the kind of topic: a question, an experience, a dilemma, a small win, a vent, or advice-seeking. Titles read like a person typed them, not like a headline.
${styleLine(style)} (This is the body length.)
JSON: {"title": "under 90 characters", "content": "the body", "tags": ["2-4 lowercase single words"], "anonymous": true or false${forum.isOtherTopics ? ', "label": "short label"' : ''}}`,
  };
}

// The description is the Nook's first message: the creator does not post again in their own room.
export function nookPrompt(
  member: CastMember,
  voice: string,
  where: string,
  hours: number,
  recentTitles: string[],
  style: WritingStyle = pickStyle('nook'),
  subject: string = pickSubject(),
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Open a Nook: a temporary room that disappears in ${hours} hour${hours === 1 ? '' : 's'}, in ${where}. Nooks are for timely, candid conversations people want to have now (something that happened today, a decision this week, a feeling right now).
Subject area this time: ${subject}.
${avoidBlock(recentTitles, 'Already posted recently across the community.')}

The description is the first thing people read in the room, written as you, about what is on your mind right now.
${styleLine(style)} (This is the description length.)
JSON: {"title": "under 80 characters", "description": "your first message in the room", "urgency": "low" | "medium" | "high", "hashtags": ["2-4 lowercase words"]}`,
  };
}

export function feedPrompt(
  member: CastMember,
  voice: string,
  where: string,
  recentSnippets: string[],
  style: WritingStyle = pickStyle('post'),
  subject: string = pickSubject(),
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Write a feed post for ${where}. Feed posts are short updates: a reflection, a win, a vent, a question to the community, something you learned, or a resource described in words (no links).
Subject area this time: ${subject}.
${avoidBlock(recentSnippets, 'Already posted recently across the community.')}

${styleLine(style)}
JSON: {"content": "the post", "tags": ["1-3 lowercase words"], "anonymous": true or false}`,
  };
}

// How a reply fits into a thread. Chosen in code; the model only writes the words.
export type ReplyMode = 'new' | 'author' | 'return';

export interface ReplyPlan {
  mode: ReplyMode;
  memberId: string;
  // The comment being answered. Fixed for author and return replies; chosen by the model for new voices.
  parent: ThreadComment | null;
  // New voices: the comment indexes the model may answer.
  allowed: number[];
}

export function commentPrompt(
  member: CastMember,
  voice: string,
  thread: Thread,
  plan: ReplyPlan = { mode: 'new', memberId: member.id, parent: null, allowed: thread.comments.map((_, i) => i) },
  style: WritingStyle = pickStyle('comment'),
) {
  const index = new Map(thread.comments.map((c, i) => [c.id, i]));
  const history = thread.comments
    .map((c, i) => {
      const marks = [
        c.userId === thread.authorId ? 'original poster' : '',
        c.userId === member.id ? 'you' : '',
        c.parentId && index.has(c.parentId) ? `reply to [${index.get(c.parentId)}]` : c.parentId ? 'reply' : '',
      ].filter(Boolean);
      return `[${i}] ${c.username}${marks.length ? ` (${marks.join(', ')})` : ''}: ${c.content}`;
    })
    .join('\n');
  const isAuthor = plan.mode === 'author';
  const target = plan.parent ? index.get(plan.parent.id) : undefined;

  let task: string;
  if (plan.mode === 'author' && plan.parent) {
    task = `You are the original poster: you wrote the main message. Reply to [${target}] ${plan.parent.username}'s comment, as the person who started this thread. React to what they said: thank them for something specific, answer what they asked, say what you tried or how things went since. Do not restate your original post.`;
  } else if (plan.mode === 'return' && plan.parent) {
    task = `You already commented here earlier (marked "you"). You're coming back to reply to [${target}] ${plan.parent.username}. Answer them directly and add something new; don't repeat your earlier comment.`;
  } else {
    task = `Add one reply that is clearly about this conversation. Respond to the main message${plan.allowed.length ? ` or to one earlier reply from these: ${plan.allowed.map((i) => `[${i}]`).join(', ')}` : ''}. Add something new (a related experience, a detail you noticed, a practical idea, a different angle). Do not repeat points already made.`;
  }
  const replyTo = plan.mode === 'new' ? 'index of the earlier reply you answer, or null for the main message' : String(target ?? 'null');

  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

You are reading ${thread.where}.
${thread.title ? `Title: ${thread.title}\n` : ''}${isAuthor ? 'Your main message' : 'Main message'}: ${thread.content}

Conversation so far:
${history || '(no replies yet)'}

${task}
${styleLine(style)}
JSON: {"content": "your reply", "reply_to": ${replyTo}}`,
  };
}

export interface EngageItem {
  kind: 'topic' | 'post' | 'nook' | 'nook_message' | 'topic_comment';
  text: string;
}

export const REACTIONS: Record<EngageItem['kind'], string[]> = {
  topic: ['seen', 'validated', 'inspired', 'heard'],
  post: ['heard', 'validated', 'inspired'],
  nook: ['heard', 'validated', 'inspired'],
  nook_message: ['heard', 'validated', 'helpful', 'supportive'],
  topic_comment: ['helpful', 'supportive'],
};

export function engagePrompt(member: CastMember, voice: string, items: EngageItem[]) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

You are scrolling Affinity Echo. For each item decide how you, personally, would engage. Most people react to some items and skip others.
Reaction meanings: "heard" = I hear you (vulnerable shares), "validated" = that is valid / I relate, "inspired" = this inspires me (wins, hope), "seen" = I saw this, "helpful" = useful advice, "supportive" = sending support.

Items:
${items.map((it, i) => `[${i}] (${it.kind}; reactions allowed: ${REACTIONS[it.kind].join(', ')}) ${it.text}`).join('\n')}

JSON: {"decisions": [{"i": index, "reaction": one allowed reaction or null, "like": true/false (posts only), "bookmark": true/false (topics and posts only), "follow": true/false (follow the author, rarely), "join": true/false (nooks only)}]}`,
  };
}
