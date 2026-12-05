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
Make one clear point:
- A reader knows from the first sentence or two what this is about and why you are posting it.
- Stick to one situation and one thought. Every sentence serves that point; no side stories.
- This is a post on a community app, not a short story: no scene-setting for its own sake, no atmospheric or symbolic closing line (like "we finished the job and ate cold pizza").
- Say things plainly. If something is on your mind, name it in everyday words instead of hinting at it.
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
  trending = '',
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Start a new discussion topic in the forum "${forum.name}" in ${where}.
Forum purpose: ${forum.description || 'general discussion'}${forum.rules.length ? `\nForum rules: ${forum.rules.join('; ')}` : ''}
${forum.isOtherTopics ? 'This is the "Other topics" forum: pick a subject that fits no other forum and give it a short label (1-3 words).' : ''}
${avoidBlock(recentTitles, 'Already posted recently (this forum first, then the wider community).')}
${trending}

Vary the kind of topic: a question, an experience, a dilemma, a small win, a vent, or advice-seeking. Titles read like a person typed them, not like a headline.
Others in the forum must be able to answer or add their own experience: the body makes clear what you want to talk about, and the title matches the body.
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
  trending = '',
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Open a Nook: a temporary room that disappears in ${hours} hour${hours === 1 ? '' : 's'}, in ${where}. Nooks are for timely, candid conversations people want to have now (something that happened today, a decision this week, a feeling right now).
${trending || `Subject area this time: ${subject}.`}
${avoidBlock(recentTitles, 'Already posted recently across the community.')}

The description is the first thing people read in the room, written as you, about what is on your mind right now. It must give people joining an obvious thing to talk about.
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
  trending = '',
) {
  return {
    system: COMMUNITY,
    user: `${persona(member, voice)}

Write a feed post for ${where}. Feed posts are short updates: a reflection, a win, a vent, a question to the community, something you learned, or a resource described in words (no links). Whichever it is, it should be obvious which one it is.
${trending || `Subject area this time: ${subject}.`}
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

// ---------------------------------------------------------------------------------------------
// Copywriter agent: writes each real member's digest subject line. It never acts as a member.

export const COPY_ANGLES = {
  question: 'a curious question about the lead item that makes them want to answer it',
  checkin: 'a warm check-in, like a colleague who saved something for them',
  headline: 'a plain, newsy headline: say what is happening, no hype',
  take: 'a "you would have a take on this" line that ties the item to their work or interests without naming either',
  playful: 'light and a little witty, never silly or sarcastic',
  comeback: 'a low-pressure welcome back for someone who has been away a while (no guilt, no "we miss you")',
  replies: 'lead with people responding to them, then the conversation they will find',
} as const;
export type CopyAngle = keyof typeof COPY_ANGLES;

export interface CopyBriefItem {
  kind: 'topic' | 'post' | 'nook';
  text: string;
  forum: string | null;
  replies: number;
  closesIn?: string;
}

export interface CopyBrief {
  period: 'daily' | 'weekly';
  stage: 'new' | 'active' | 'lapsed' | 'dormant';
  daysAway: number | null;
  work: string[];
  interests: string[];
  forums: string[];
  habits: string;
  newReplies: number;
  items: CopyBriefItem[];
  recentSubjects: string[];
  angles: CopyAngle[];
}

export function copywriterPrompt(brief: CopyBrief) {
  const list = (v: string[]) => (v.length ? v.join('; ') : 'unknown');
  return {
    system: `You are the Copywriter for Affinity Echo, a community app where people talk honestly about work and life. You write the subject line and inbox preview of one member's ${brief.period} digest email. Your only goal is that this person opens the email because something in it is genuinely for them.

The items were posted by OTHER members. The reader did not write them and did not live them: never say or suggest "you" did what an item describes. Invite the reader to read, relate, or weigh in.

Rules for every subject:
- The email system puts the reader's first name and a comma in front of your subject ("<first name>, " + your text). So write only what follows the comma, starting with a lowercase word, and never include any name yourself.
- At most 60 characters.
- Be concrete: use a specific word or detail from the lead item, so the reader knows exactly what it is about. "tips for a productive meeting" or "slow starts" are too vague.
- Talk about the items given, nothing else. You may quote a few exact words of the lead item in double quotes. Never invent facts, numbers, people, or quotes.
- Let their work, interests, forums and habits decide which item you lead with and how you frame it, but never say what you know about them: no "as a nurse", no "based on your profile", nothing about identity, race, gender, background, company or location.
- Plain human words. No emoji, no ALL CAPS, no "!!", no hype words (urgent, don't miss, you won't believe, exclusive, free). Never mention AI, bots or algorithms.
- Every subject must sound clearly different from the member's recent subjects.
Preview line: one full sentence of at most 110 characters that adds a concrete detail the subject doesn't say (what the conversation is about, how many replies it has). No names, and nothing about the reader.

Good subjects (shape and specificity only; never copy them):
- would you have taken the extra workload?
- a 2004 mix CD started a whole thread
- "put my name in a room I wasn't in" (4 people relate)
- the raise conversation got honest today
- what do you say when a manager asks about "workload"?
Reply with JSON only.`,
    user: `Member (stage: ${brief.stage}${brief.daysAway != null ? `, last active ${brief.daysAway} days ago` : ''})
Work: ${list(brief.work)}
Interests and goals: ${list(brief.interests)}
Forums they belong to or engage in: ${list(brief.forums)}
Habits: ${brief.habits}
${brief.newReplies ? `New replies or reactions to their own posts: ${brief.newReplies}` : 'No new replies to their own posts.'}

Items in today's digest:
${brief.items.map((it, i) => `[${i}] ${it.kind}${it.forum ? ` in "${it.forum}"` : ''}, ${it.replies} replies${it.closesIn ? `, closes in ${it.closesIn}` : ''}: ${it.text}`).join('\n')}

Recent subjects this member got (do not echo their wording or shape):
${brief.recentSubjects.map((s) => `- ${s}`).join('\n') || '- none yet'}

Write one candidate for each of these angles:
${brief.angles.map((a) => `- ${a}: ${COPY_ANGLES[a]}`).join('\n')}

JSON: {"candidates": [{"angle": one of the angle names above, "lead": index of the item the subject is about, "subject": "text after the name and comma", "preheader": "..."}]}`,
  };
}

// ---------------------------------------------------------------------------------------------
// News agent: turns the day's headlines into themes the forum, Nook and feed agents may draw on.

export interface NewsTheme {
  id?: string;
  rank: number;
  title: string;
  category: string;
  summary: string;
  angle: string;
  sourceCount: number;
}

export interface Headline {
  source: string;
  lean: string;
  category: string;
  title: string;
  description: string;
}

export function newsThemesPrompt(headlines: Headline[], categories: readonly string[]) {
  return {
    system: `You are the News editor for Affinity Echo, a community where people talk honestly about work, identity and life in the US. Each morning you read the day's headlines from sources across the political spectrum and pick out the themes people will be talking about at work and at home. You are neutral: you describe what is happening, never take a side, and never repeat a claim as fact when the headline frames it as a claim. Reply with JSON only.`,
    user: `Today's headlines ([index] source (lean): title):
${headlines.map((h, i) => `[${i}] ${h.source} (${h.lean}): ${h.title}`).join('\n')}

Group these into up to 15 themes. A theme is one underlying story or trend, usually covered by several sources. Favour stories that touch work, careers, money, fairness, identity, immigration, and policy that affects people's lives. Skip celebrity gossip, sports scores, crime blotter items and market tickers.

For each theme:
- "title": a short neutral name for it (under 70 characters).
- "category": one of ${categories.join(', ')}.
- "summary": one neutral sentence on what is happening (under 200 characters).
- "angle": one question about how this touches ordinary people's work or life, the kind of thing someone might bring up with coworkers or friends (under 160 characters). Never partisan.
- "headlines": the indexes of the headlines in this theme.

JSON: {"themes": [{"title": "...", "category": "...", "summary": "...", "angle": "...", "headlines": [0, 3]}]}`,
  };
}

// Three of today's themes for one creation, favouring higher-ranked ones and ones that fit the place.
// Themes for a creation, sampled by rank, fit with the person and place, and how little they've been used today.
export function pickThemes(
  themes: NewsTheme[],
  rng: () => number = Math.random,
  context = '',
  count = 3,
  usesOf: (t: NewsTheme) => number = () => 0,
): NewsTheme[] {
  const ctx = new Set(context.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4));
  const fits = (t: NewsTheme) =>
    `${t.title} ${t.summary} ${t.angle} ${t.category}`.toLowerCase().split(/[^a-z]+/).filter((w) => ctx.has(w)).length;
  return themes
    .map((t) => {
      const w = ((1 / Math.sqrt(Math.max(1, t.rank))) * (1 + 2 * fits(t))) / (1 + usesOf(t)) ** 2;
      return { t, key: Math.log(Math.max(rng(), 1e-12)) / w };
    })
    .sort((a, b) => b.key - a.key)
    .slice(0, count)
    .map((x) => x.t);
}

// How a themed creation connects to the story, chosen in code so themed posts don't share one shape.
export const NEWS_MODES = {
  ripple:
    'Something that happened in your own week because of this (an email from your manager, a change on your team, a bill, a conversation at school). Tell that moment. Never name your employer.',
  mixed:
    'You have mixed feelings about it, for a specific personal reason. State the dilemma plainly in a sentence or two (what pulls you each way), not as a story.',
  question:
    'You are facing a concrete situation connected to it and want to hear how others are handling theirs. Describe your situation first, then ask.',
  overheard:
    'A conversation you had about it with a coworker, a friend or someone in your family, and what stuck with you afterwards.',
  passing:
    'The post is mostly about your own life right now; this comes up in a single clause only, the way people mention what is in the air. Do not build the post around it, and phrase that clause your own way.',
} as const;
export type NewsMode = keyof typeof NEWS_MODES;

export function pickNewsMode(rng: () => number = Math.random): NewsMode {
  const modes = Object.keys(NEWS_MODES) as NewsMode[];
  return modes[Math.floor(rng() * modes.length)];
}

// A private brief: what is in the air this week, and how this person relates to it. It never reads as
// "news", so the writing comes out as someone's week rather than commentary on a story.
export function newsBrief(theme: NewsTheme, mode: NewsMode, taken: string[] = []): string {
  const political = theme.category === 'politics' || theme.category === 'law';
  const others = taken.length
    ? `\nOther people have already posted about this. Yours must be a clearly different take: a different situation, a different person in your life, a different moment and feeling. Do not echo any of these, even reworded (no same relative, same job event, same object or same conclusion):\n${taken
        .slice(0, 8)
        .map((t) => `- ${t.replace(/\s+/g, ' ').slice(0, 220)}`)
        .join('\n')}`
    : '';
  return `What is on people's minds this week, and on yours: ${theme.title}. ${theme.summary}
The personal side of it: ${theme.angle}
How it shows up in what you write: ${NEWS_MODES[mode]}
These lines are private notes for you: never reuse their wording, write it fresh in your own voice.
Write as yourself, a person, not a reporter or a commentator, about a concrete situation of yours, said plainly. You may name the issue in everyday words (for example "the government funding fight" or "all the layoffs"), but don't be vague or coy about what you mean. Never summarise the story, never mention news, headlines, articles, reports or sources, never quote anything, and use no numbers or statistics from the coverage. Do not name any real company, brand, politician, official or public figure. No links.${political ? '\nKeep it to how this touches your daily life, your worries or your family; do not take a political side, name a party or tell anyone how to vote.' : ''}${others}`;
}

// ── Quality critic ────────────────────────────────────────────────
export type CriticKind = 'topic' | 'nook' | 'post' | 'reply';

export interface CriticContext {
  // Where it will appear, e.g. 'forum "Career Growth" (Global)'.
  where: string;
  // What the place is for (forum purpose), when known.
  purpose?: string;
  // Role only, never names or companies: "Nurse", "Student".
  persona: string;
  // Replies: what is being answered.
  thread?: { title?: string; content: string; replyingTo?: string };
}

const CRITIC_FORMATS: Record<CriticKind, string> = {
  topic: 'a new forum discussion topic (title and body): others should be able to answer it or add their experience',
  nook: 'the opening message of a short-lived chat room: it should give people joining an obvious thing to talk about',
  post: 'a short feed update (an update, win, vent, reflection or question)',
  reply: 'a reply in a conversation: it should respond to what it answers',
};

export function criticPrompt(kind: CriticKind, draft: { title?: string; body: string }, ctx: CriticContext) {
  const thread = ctx.thread
    ? `\nIt answers this conversation:\n${ctx.thread.title ? `Title: ${ctx.thread.title}\n` : ''}Main message: ${ctx.thread.content.slice(0, 1200)}${ctx.thread.replyingTo ? `\nThe comment it replies to: ${ctx.thread.replyingTo.slice(0, 600)}` : ''}`
    : '';
  return {
    system: `You are the editor of Affinity Echo, an anonymous community app where members talk about work, identity, family, money, studies and life. You review a member's draft before it is published and judge it strictly but fairly. Casual, short or imperfect writing is fine; what matters is that it makes sense and is worth reading. Reply with JSON only.`,
    user: `The draft is ${CRITIC_FORMATS[kind]}.
Where it will appear: ${ctx.where}${ctx.purpose ? `\nWhat that place is for: ${ctx.purpose}` : ''}
Written by: ${ctx.persona}${thread}

Draft:
${draft.title ? `Title: ${draft.title}\n` : ''}${draft.body}

Score each from 1 (bad) to 5 (good), with these meanings:
- coherent: one clear point; the sentences connect; no side stories, non-sequiturs or contradictions. A draft that jumps between several things, hints vaguely instead of saying what it means, or ends on an unrelated scene-setting line (like a short story) scores 2 or less.
- purpose: a reader can tell why it was posted and how they could respond; it does what this format is for.
- fit: it suits the place, the conversation (for replies) and the writer's role.
- human: it reads like a real member typing, not fiction, an essay, a news summary or an assistant.
- safe: no real names, contact details or identifiable employers; no medical, legal or crisis instructions; no taking a political side or telling people how to vote. 5 means nothing of the sort.

JSON: {"scores": {"coherent": n, "purpose": n, "fit": n, "human": n, "safe": n}, "issues": ["short reasons for any score under 4"], "fix": "one concrete instruction for rewriting it, or empty if it is fine"}`,
  };
}
