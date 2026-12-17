// Digest subject framings: true, recognisable, rotating, and always on one phone line.
import {
  FRAMINGS, FramingContext, SUBJECT_MAX, clipWords, compose, fallbackSubject, framingOf, rankFramings,
} from '../../modules/digest/digest-framings';

const ctx = (over: Partial<FramingContext> = {}): FramingContext => ({ kind: 'topic', replies: 1, newReplies: 0, period: 'daily', ...over });
const TOPIC = "a director's vague email about staffing";

describe('digest framings', () => {
  it('each one names the member first, says it is a conversation, and is recognised later', () => {
    const all = ctx({ kind: 'nook', closesIn: '9h', newReplies: 2, replies: 4, stage: 'lapsed' });
    for (const f of FRAMINGS) {
      const s = compose('Maria', f.key, TOPIC, { ...all, period: f.key === 'week' ? 'weekly' : 'daily' });
      expect(s.startsWith('Maria, ')).toBe(true);
      expect(s).toContain(TOPIC);
      expect(framingOf(s)).toBe(f.key);
    }
    expect(framingOf('Maria, insurance in flux')).toBeNull();
  });

  it('offers only framings that are true', () => {
    const keys = (c: FramingContext) => rankFramings(c, 's');
    expect(keys(ctx())).not.toEqual(expect.arrayContaining(['count']));
    expect(keys(ctx())).not.toContain('replies');
    expect(keys(ctx())).not.toContain('nook');
    expect(keys(ctx())).not.toContain('comeback');
    expect(keys(ctx())).not.toContain('week');
    expect(keys(ctx({ replies: 3 }))).toContain('count');
    expect(keys(ctx({ kind: 'nook', closesIn: '5h' }))).toContain('nook');
    expect(keys(ctx({ kind: 'nook', closesIn: '5h' }))).not.toContain('stories');
    expect(keys(ctx({ period: 'weekly' }))).not.toContain('today');
    // Replies to the member come first; the count uses the item's real number.
    expect(keys(ctx({ newReplies: 1 }))[0]).toBe('replies');
    expect(compose('Sam', 'count', TOPIC, ctx({ replies: 7 }))).toBe(`Sam, 7 replies and counting on ${TOPIC}`);
  });

  it('never gives a member the same framing within five days', () => {
    const recent: string[] = [];
    const used: string[] = [];
    for (let d = 1; d <= 14; d++) {
      const key = rankFramings(ctx({ replies: 4 }), `u1:2026-12-${d}`, recent)[0];
      used.push(key);
      recent.unshift(compose('Maria', key, 'x y z', ctx({ replies: 4 })));
      recent.splice(5);
    }
    for (let i = 0; i < used.length; i++) expect(used.slice(Math.max(0, i - 5), i)).not.toContain(used[i]);
  });

  it('spreads framings across members on the same day', () => {
    const used: Record<string, number> = {};
    const picks = Array.from({ length: 20 }, (_, i) => {
      const key = rankFramings(ctx({ stage: 'lapsed' }), `u${i}:2026-12-07`, [], used)[0];
      used[key] = (used[key] ?? 0) + 1;
      return key;
    });
    expect(new Set(picks).size).toBeGreaterThanOrEqual(7);
    expect(Math.max(...Object.values(used))).toBeLessThanOrEqual(5);
  });

  it('cuts long text at a word, never mid-word', () => {
    expect(clipWords('my director sent a vague email about staffing changes', 30)).toBe('my director sent a vague…');
    expect(clipWords('short', 30)).toBe('short');
  });

  it('builds the template subject from the title, in quotes, on one line', () => {
    const long = 'My delivery side hustle just got a lot more complicated and I need advice from people who know';
    for (const name of ['Al', 'Christopher', 'Maximilianotheodore']) {
      for (const seed of ['a', 'b', 'c', 'd']) {
        const { subject, framing } = fallbackSubject(name, long, ctx({ replies: 4 }), seed);
        expect(subject.startsWith(`${name}, `)).toBe(true);
        expect(subject.length).toBeLessThanOrEqual(SUBJECT_MAX);
        expect(subject).toMatch(/"My delivery side hustle[^"]*"/);
        // Whatever is kept ends on a whole word of the title.
        const kept = subject.match(/"([^"]*)"/)![1].replace(/…$/, '');
        expect(long.startsWith(kept)).toBe(true);
        expect([' ', undefined]).toContain(long[kept.length]);
        expect(framingOf(subject)).toBe(framing);
      }
    }
    // A short title is quoted whole, without its end punctuation.
    expect(fallbackSubject('Sam', 'Night shift check-in!', ctx({ kind: 'nook', closesIn: '9h' }), 's').subject).toContain('"Night shift check-in"');
  });
});
