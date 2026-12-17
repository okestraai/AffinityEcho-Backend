jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));
jest.mock('../../common/utils/logger.util', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import * as path from 'path';
import * as ejs from 'ejs';
import { getPool } from '../../database/pg-client';
import { DigestService, DigestRecipient } from '../../modules/digest/digest.service';
import { framingOf } from '../../modules/digest/digest-framings';
import { DigestCronJobs } from '../../jobs/digest-cron.jobs';
import {
  digestUnsubscribeToken,
  readDigestUnsubscribeToken,
} from '../../modules/digest/digest-token';
import { ContentTypeFilter } from '../../modules/feeds/dto/query-feed.dto';

const NOW = Date.parse('2026-12-07T13:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3600000).toISOString();
const hoursAhead = (h: number) => new Date(NOW + h * 3600000).toISOString();
const ME: DigestRecipient = { id: '11111111-1111-1111-1111-111111111111', email: 'me@mail.com', username: 'me' };

const topic = (id: string, author: string, extra: any = {}) => ({
  content_type: 'topic', content_id: id, user_id: author, created_at: hoursAgo(2),
  author: { display_name: author }, is_anonymous: false,
  content: { title: `Topic ${id}`, text: 'Some words here', forum_name: 'Career Growth', forum_id: 'f-other', space: null },
  engagement: { comments: 4, likes: 6 }, ...extra,
});
const post = (id: string, author: string, extra: any = {}) => ({
  content_type: 'post', content_id: id, user_id: author, created_at: hoursAgo(3),
  author: { display_name: author }, content: { text: `Post ${id}` }, engagement: { comments: 1, likes: 2 }, ...extra,
});
const nook = (id: string, author: string, expiresInH: number) => ({
  content_type: 'nook_message', content_id: id, user_id: author, created_at: hoursAgo(1),
  author: { display_name: author },
  content: { title: `Nook ${id}`, text: 'Come talk', expires_at: hoursAhead(expiresInH), nook_members: 5 },
  engagement: { comments: 9, likes: 0 },
});

function setup(opts: {
  topics?: any[]; posts?: any[]; nooks?: any[]; sentIds?: string[]; joined?: string[];
  activity?: any[]; claimed?: boolean; spaces?: string[]; recipients?: any[];
  lastSentAt?: string; copy?: any;
} = {}) {
  const queries: { sql: string; params: any[] }[] = [];
  const query = jest.fn(async (sql: string, params: any[] = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM user_profiles')) return { rows: opts.recipients ?? [] };
    if (sql.includes('max(sent_at)')) return { rows: [{ at: opts.lastSentAt ?? null }] };
    if (sql.includes('SELECT subject FROM email_digests')) return { rows: [] };
    if (sql.includes('SELECT item_ids')) return { rows: [{ item_ids: opts.sentIds ?? [] }] };
    if (sql.includes('FROM forum_members')) return { rows: (opts.joined ?? []).map((forum_id) => ({ forum_id })) };
    if (sql.includes('FROM notifications')) return { rows: opts.activity ?? [] };
    if (sql.includes('INSERT INTO email_digests')) return { rows: opts.claimed === false ? [] : [{ id: 'd1' }] };
    return { rows: [], rowCount: 1 };
  });
  (getPool as jest.Mock).mockReturnValue({ query });

  const feeds = {
    getAggregatedFeed: jest.fn(async (_u: string, q: any) => ({
      data:
        q.contentType === ContentTypeFilter.TOPIC ? opts.topics ?? []
        : q.contentType === ContentTypeFilter.POST ? opts.posts ?? []
        : opts.nooks ?? [],
    })),
  };
  const spaces = { forUser: jest.fn().mockResolvedValue({ spaces: opts.spaces ?? [] }) };
  const email = { sendDigestEmail: jest.fn().mockResolvedValue(undefined) };
  const config = {
    get: (k: string) =>
      ({ FRONTEND_URL: 'https://app.test', BACKEND_URL: 'https://api.test', JWT_SECRET: 'secret' } as any)[k],
  };
  // Stored first names decrypt to the text after "enc:".
  const encryption = { decrypt: (v: string) => { if (!v.startsWith('enc:')) throw new Error('bad'); return v.slice(4); } };
  // The Copywriter agent: by default it falls back to the template subject.
  const copywriter = {
    write: jest.fn(async (r: any) => opts.copy ?? { subject: r.fallback, angle: r.fallbackFraming ?? 'template', source: 'template' }),
  };
  const service = new DigestService(config as any, feeds as any, spaces as any, email as any, encryption as any, copywriter as any);
  return { service, feeds, email, queries, copywriter };
}

describe('DigestService recipients', () => {
  it('never includes AI-operated accounts, even if their email is turned on', async () => {
    const { service, queries } = setup({
      recipients: [
        { id: 'a', email: 'real@mail.com' },
        { id: 'b', email: 'bot+seed9@affinityecho.dev' },
        { id: 'c', email: 'Bot+SEED10@x.com' },
      ],
    });
    const list = await service.recipients();
    expect(list.map((u) => u.id)).toEqual(['a']);
    const sql = queries[0].sql;
    for (const rule of ['email_notifications = true', "<> 'never'", 'is_deleted', 'is_deactivated', 'is_suspended', 'has_completed_onboarding', "NOT ILIKE '%+seed%'"])
      expect(sql).toContain(rule);
  });
});

describe('DigestService.build', () => {
  it('picks fresh, open, unrepeated items with one per author', async () => {
    const { service } = setup({
      topics: [
        topic('t1', 'ann'),
        topic('t2', 'ann'), // same author as t1
        topic('t3', 'bob', { created_at: hoursAgo(30) }), // too old for a daily digest
        topic('t4', 'cat'),
        topic('t5', 'dan'), // already sent this week
        topic('t6', 'eve'),
        topic('t7', 'fay'),
      ],
      posts: [post('p1', 'ann'), post('p2', 'gus')],
      nooks: [nook('n1', 'hal', 2), nook('n2', 'ivy', 10)],
      sentIds: ['t5'],
    });
    const d = await service.build(ME, 'daily', NOW);
    expect(d.topics.map((t) => t.id)).toEqual(['t1', 't4', 't6']);
    expect(d.posts.map((p) => p.id)).toEqual(['p2']); // ann already featured
    expect(d.nooks.map((n) => n.id)).toEqual(['n2']); // n1 closes too soon
    expect(d.nooks[0].closesIn).toBe('10h');
    expect(d.topics[0].url).toBe('https://app.test/dashboard/forums/topic/t1?utm_source=digest&utm_medium=email&utm_campaign=daily');
  });

  it('lifts topics in forums the member joined and in their own space', async () => {
    const { service } = setup({
      topics: [
        topic('t1', 'a'),
        topic('t2', 'b'),
        topic('t3', 'c', { content: { title: 'Mine', text: 'x', forum_id: 'f-joined', space: 'Target' } }),
      ],
      joined: ['f-joined'],
      spaces: ['Target'],
    });
    const d = await service.build(ME, 'daily', NOW);
    expect(d.topics[0].id).toBe('t1');
    expect(d.topics.map((t) => t.id)).toEqual(['t1', 't3', 't2']);
  });

  it('hides the author of anonymous items', async () => {
    const { service } = setup({ topics: [topic('t1', 'ann', { is_anonymous: true })] });
    const d = await service.build(ME, 'daily', NOW);
    expect(d.topics[0].author).toBe('Anonymous');
  });

  it('reads the member feed, so blocked, hidden and private items are already left out', async () => {
    const { service, feeds } = setup();
    await service.build(ME, 'weekly', NOW);
    expect(feeds.getAggregatedFeed).toHaveBeenCalledTimes(3);
    for (const call of feeds.getAggregatedFeed.mock.calls) expect(call[0]).toBe(ME.id);
  });
});

describe('DigestService.send', () => {
  it('sends once a day, records the items and marks activity delivered', async () => {
    const { service, email, queries } = setup({
      topics: [topic('t1', 'a'), topic('t2', 'b')],
      activity: [{ id: 'nt1', title: 'New reply', message: 'Someone replied' }],
    });
    expect(await service.send(ME, 'daily', { now: NOW })).toBe('sent');
    const [to, subject, data] = email.sendDigestEmail.mock.calls[0];
    expect(to).toBe('me@mail.com');
    // Replies to the member come first, then the top item by its own title.
    expect(subject).toBe('me, you have replies, plus a talk on "Topic t1"');
    expect(data.username).toBe('me');
    expect(data.unsubscribeUrl).toMatch(/^https:\/\/api\.test\/api\/v1\/email\/unsubscribe\?token=/);
    expect(data.settingsUrl).toContain('/dashboard/profile?tab=settings&utm_source=digest');
    expect(data.appStoreUrl).toBe('https://apps.apple.com/app/id6762884859');
    expect(data.playStoreUrl).toBe('https://play.google.com/store/apps/details?id=com.okestra.affinityecho');
    expect(data.badgeBaseUrl).toBe('https://app.test');
    const finish = queries.find((q) => q.sql.includes('UPDATE email_digests'))!;
    expect(finish.params[2]).toBe('sent');
    expect(JSON.parse(finish.params[3])).toEqual(['t1', 't2']);
    expect(queries.some((q) => q.sql.includes('UPDATE notifications') && q.params[0][0] === 'nt1')).toBe(true);
  });

  it('records the outcome with casts Postgres accepts, plus the copy it went out with', async () => {
    const { service, queries } = setup({ topics: [topic('t1', 'a'), topic('t2', 'b')] });
    await service.send(ME, 'daily', { now: NOW });
    const finish = queries.find((q) => q.sql.includes('UPDATE email_digests'))!;
    // Without the casts Postgres rejects it: "inconsistent types deduced for parameter $3".
    expect(finish.sql).toContain('status = $3::varchar');
    expect(finish.sql).toContain("WHEN $3::varchar = 'sent'");
    // The template subject records the framing it used.
    expect(finish.params.slice(5)).toEqual([expect.stringMatching(/^me, .*"Topic t1"/), expect.any(String), 'template']);
    expect(finish.params[6]).not.toBe('template');
  });

  it('only counts content newer than the last digest, and skips when nothing is new', async () => {
    // Yesterday's digest went out 1h ago; both topics are 2h old, so they were already covered.
    const { service, email, queries } = setup({
      topics: [topic('t1', 'a'), topic('t2', 'b')],
      lastSentAt: hoursAgo(1),
    });
    expect(await service.send(ME, 'daily', { now: NOW })).toBe('skipped');
    expect(email.sendDigestEmail).not.toHaveBeenCalled();
    expect(queries.find((q) => q.sql.includes('UPDATE email_digests'))!.params[2]).toBe('skipped');
  });

  it("uses the Copywriter's subject and preview line, and puts its lead item first", async () => {
    const { service, email, copywriter, queries } = setup({
      topics: [topic('t1', 'a'), topic('t2', 'b')],
      copy: { subject: 'me, would you push back here?', preheader: 'Two takes so far', lead: 1, angle: 'question', source: 'agent' },
    });
    expect(await service.send(ME, 'daily', { now: NOW })).toBe('sent');
    const req = copywriter.write.mock.calls[0][0];
    expect(req.name).toBe('me');
    expect(req.items.map((i: any) => i.text)).toEqual(['Topic t1', 'Topic t2']);
    expect(req.fallback).toMatch(/^me, /);
    const [, subject, data] = email.sendDigestEmail.mock.calls[0];
    expect(subject).toBe('me, would you push back here?');
    expect(data.preheader).toBe('Two takes so far');
    expect(data.topics.map((t: any) => t.id)).toEqual(['t2', 't1']);
    const finish = queries.find((q) => q.sql.includes('UPDATE email_digests'))!;
    expect(finish.params.slice(5)).toEqual(['me, would you push back here?', 'question', 'agent']);
  });

  it("doesn't send a second digest the same day", async () => {
    const { service, email } = setup({ topics: [topic('t1', 'a'), topic('t2', 'b')], claimed: false });
    expect(await service.send(ME, 'daily', { now: NOW })).toBe('already_sent');
    expect(email.sendDigestEmail).not.toHaveBeenCalled();
  });

  it('skips a thin day instead of sending an empty email', async () => {
    const { service, email } = setup({ topics: [topic('t1', 'a')] });
    expect(await service.send(ME, 'daily', { now: NOW })).toBe('skipped');
    expect(email.sendDigestEmail).not.toHaveBeenCalled();
  });

  it('never emails an AI-operated account', async () => {
    const { service, email } = setup({ topics: [topic('t1', 'a'), topic('t2', 'b')] });
    expect(await service.send({ ...ME, email: 'x+seed3@affinityecho.dev' }, 'daily', { now: NOW })).toBe('skipped');
    expect(email.sendDigestEmail).not.toHaveBeenCalled();
  });

  it('a preview sends the same subject a member gets and is neither claimed nor recorded', async () => {
    const { service, email, queries } = setup({ topics: [topic('t1', 'a'), topic('t2', 'b')], posts: [post('p1', 'c')] });
    const result = await service.preview(ME, 'daily', NOW);
    expect(result.items).toBe(3);
    expect(result.subject).toMatch(/^me, /);
    expect(email.sendDigestEmail.mock.calls[0][1]).toBe(result.subject);
    expect(email.sendDigestEmail.mock.calls[0][2]).not.toHaveProperty('previewSubject');
    expect(queries.some((q) => q.sql.includes('email_digests') && !q.sql.includes('SELECT'))).toBe(false);
  });
});

describe('Digest subject', () => {
  const content = (over: any = {}) => ({ topics: [], posts: [], nooks: [], activity: [], ...over });
  const item = (over: any) => ({ kind: 'topic', id: 'x', authorId: 'a', title: 'Asking for a raise after a great review', snippet: 's', where: null, author: 'a', comments: 5, reactions: 1, url: 'u', ...over });
  const { service } = setup();

  it("opens with the member's first name, or their username without one", () => {
    expect(service.nameFor({ ...ME, first_name_encrypted: 'enc:maria' })).toBe('Maria');
    expect(service.nameFor({ ...ME, first_name_encrypted: 'enc:Ana Lucia' })).toBe('Ana');
    expect(service.nameFor({ ...ME, first_name_encrypted: 'garbled' })).toBe('me');
    expect(service.nameFor({ ...ME, first_name_encrypted: 'enc:12345' })).toBe('me');
    expect(service.nameFor({ ...ME, username: null })).toBe('there');
  });

  it('says members are discussing the top item, and rotates the framing by member and day', () => {
    const c = content({ topics: [item({})] });
    const lines = new Set(['u1:2026-12-07', 'u2:2026-12-07', 'u3:2026-12-07', 'u1:2026-12-08', 'u1:2026-12-09'].map((seed) => service.subject(c, 'daily', 'Maria', seed)));
    expect(lines.size).toBeGreaterThan(2);
    for (const line of lines) {
      expect(line.startsWith('Maria, ')).toBe(true);
      expect(line).toContain('"Asking for a raise');
      expect(framingOf(line)).not.toBeNull();
      expect(line.length).toBeLessThanOrEqual(78);
    }
    expect(service.subject(c, 'daily', 'Maria', 'u1:2026-12-07')).toBe(service.subject(c, 'daily', 'Maria', 'u1:2026-12-07'));
  });

  it("avoids the framing of the member's recent subjects", () => {
    const c = content({ topics: [item({})] });
    const first = service.subject(c, 'daily', 'Maria', 'u1:2026-12-07');
    const next = service.subject(c, 'daily', 'Maria', 'u1:2026-12-07', [first]);
    expect(framingOf(next)).not.toBe(framingOf(first));
  });

  it('fits a long headline on one phone line, cut at a word', () => {
    const long = 'word '.repeat(60);
    const line = service.subject(content({ topics: [item({ title: long })] }), 'daily', 'Christopher', 's');
    expect(line.length).toBeLessThanOrEqual(78);
    expect(line).toMatch(/"(word )*word…"/);
  });

  it('says how long a Nook stays open, and puts replies to the member first', () => {
    const nookLine = service.subject(content({ nooks: [item({ kind: 'nook', title: 'Night shift check-in', closesIn: '9h', comments: 1 })] }), 'daily', 'Sam', 's');
    expect(nookLine).toContain('"Night shift check-in"');
    expect(service.subject(content({ activity: [{ id: '1', title: 't', message: 'm' }], topics: [item({})] }), 'daily', 'Sam', 's'))
      .toMatch(/^Sam, you have replies, plus a talk on "Asking for a raise/);
    expect(service.subject(content({ activity: [{ id: '1', title: 't', message: 'm' }, { id: '2', title: 't', message: 'm' }] }), 'daily', 'Sam', 's'))
      .toBe('Sam, you have 2 new updates on AffinityEcho');
  });
});

describe('Unsubscribe tokens', () => {
  const id = ME.id;
  it('reads back the member it was made for', () => {
    expect(readDigestUnsubscribeToken(digestUnsubscribeToken(id, 's'), 's')).toBe(id);
  });
  it('rejects tampered, foreign or empty tokens', () => {
    const token = digestUnsubscribeToken(id, 's');
    const other = Buffer.from('22222222-2222-2222-2222-222222222222').toString('base64url');
    expect(readDigestUnsubscribeToken(`${other}.${token.split('.')[1]}`, 's')).toBeNull();
    expect(readDigestUnsubscribeToken(token, 'other-secret')).toBeNull();
    expect(readDigestUnsubscribeToken('', 's')).toBeNull();
    expect(readDigestUnsubscribeToken('garbage', 's')).toBeNull();
  });
});

describe('Digest schedule', () => {
  it('follows the admin setting first, then the member', () => {
    expect(DigestCronJobs.periodFor('daily', 'daily', false)).toBe('daily');
    expect(DigestCronJobs.periodFor('daily', null, false)).toBe('daily');
    expect(DigestCronJobs.periodFor('daily', 'weekly', false)).toBeNull();
    expect(DigestCronJobs.periodFor('daily', 'weekly', true)).toBe('weekly');
    expect(DigestCronJobs.periodFor('weekly', 'daily', true)).toBe('weekly');
    expect(DigestCronJobs.periodFor('daily', 'never', true)).toBeNull();
    expect(DigestCronJobs.periodFor('never', 'daily', true)).toBeNull();
  });
});

describe('Digest template', () => {
  it('renders every section, the links and the unsubscribe footer', async () => {
    const html = await ejs.renderFile(
      path.resolve(__dirname, '../../common/templates/emails/digest.ejs'),
      {
        username: 'Sam', period: 'daily', appUrl: 'https://app.test/dashboard',
        settingsUrl: 'https://app.test/settings', unsubscribeUrl: 'https://api.test/unsub?token=x',
        appStoreUrl: 'https://apps.apple.com/app/id1', playStoreUrl: 'https://play.google.com/store/apps/details?id=x', badgeBaseUrl: 'https://app.test',
        activity: [{ title: 'New reply', message: 'Ann replied' }],
        topics: [{ title: 'Asking for a raise', snippet: 'How do you', where: 'Salary', author: 'ann', comments: 1, reactions: 3, url: 'https://app.test/t1' }],
        posts: [{ snippet: 'Big week <b>', author: 'bob', comments: 2, reactions: 1, url: 'https://app.test/p1' }],
        nooks: [{ title: 'Late shift', snippet: '', author: 'x', comments: 4, reactions: 6, closesIn: '5h', url: 'https://app.test/n1' }],
      },
    );
    for (const text of ['Hi Sam', 'Your activity', 'Asking for a raise', '1 reply', '3 reactions', 'From the feed', 'Nooks open now', 'closes in 5h', 'https://api.test/unsub?token=x', 'Unsubscribe from digests'])
      expect(html).toContain(text);
    // Every item and the activity section get a brand-colour button, plus the main one.
    for (const label of ['See your notifications', 'Join the discussion', 'Read and comment', 'Join the Nook', 'Open AffinityEcho'])
      expect(html).toContain(label + ' &rarr;');
    expect(html.match(/bgcolor="#9333ea"/g)).toHaveLength(5);
    expect(html).toContain('linear-gradient(90deg,#9333ea,#4f46e5)');
    // Get the app: both stores, as PNG badges (mail clients don't show SVG).
    expect(html).toContain('Take AffinityEcho with you');
    expect(html).toContain('href="https://apps.apple.com/app/id1"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=x"');
    expect(html).toContain('src="https://app.test/badges/app-store.png"');
    expect(html).toContain('src="https://app.test/badges/google-play.png"');
    expect(html).toContain('href="https://app.test/t1" target="_blank" style="display:inline-block');
    expect(html).toContain('Big week &lt;b&gt;');
    expect(html).not.toContain('subject line');
  });

  it("shows the Copywriter's preview line and opening line when there are any", async () => {
    const file = path.join(__dirname, '../../common/templates/emails/digest.ejs');
    const base = {
      username: 'Maria', period: 'daily', topics: [], posts: [], nooks: [], activity: [],
      appUrl: 'a', settingsUrl: 's', unsubscribeUrl: 'u',
    };
    const html = await ejs.renderFile(file, { ...base, preheader: 'Five people shared what worked', intro: 'A pay conversation you might weigh in on.' });
    expect(html).toContain('Five people shared what worked');
    expect(html).toContain('Hi Maria,<br>A pay conversation you might weigh in on.');
    const plain = await ejs.renderFile(file, base);
    expect(plain).toContain("Hi Maria, here's what people are talking about.");
  });
});
