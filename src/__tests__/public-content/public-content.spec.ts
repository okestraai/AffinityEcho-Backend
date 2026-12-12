// Shared links: Global content readable signed out, trimmed to what anyone may see.
import { NotFoundException } from '@nestjs/common';
import { getPool } from '../../database/pg-client';
import { PublicContentService, authorOf, escapeHtml, previewPage, safeAvatar } from '../../modules/public-content/public-content.service';
import { trackServerEvent } from '../../modules/analytics/server-events';

jest.mock('../../database/pg-client', () => ({ getPool: jest.fn() }));
jest.mock('../../modules/analytics/server-events', () => ({ trackServerEvent: jest.fn() }));

const ID = '11111111-1111-4111-8111-111111111111';
const FORBIDDEN = ['user_id', 'creator_id', 'first_name_encrypted', 'last_name_encrypted', 'email', 'company_name', 'company_encrypted', 'origin_ip_country'];

// Walks the whole response so nothing private can slip through, however nested.
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  return out;
}

const privateUser = { user_id: 'u-secret', email: 'x@y.z', first_name_encrypted: 'enc', last_name_encrypted: 'enc', origin_ip_country: 'US' };
const comments = [
  { id: 'c1', parent_id: null, content: 'Same here', created_at: new Date('2026-12-01'), is_anonymous: false, username: 'QuietFox12', avatar: '🦊', ...privateUser },
  { id: 'c2', parent_id: 'c1', content: 'Me too', created_at: new Date('2026-12-02'), is_anonymous: true, username: 'BoldBear9', avatar: '🐻', ...privateUser },
];

describe('PublicContentService', () => {
  let query: jest.Mock;
  let spaces: any;
  let main: any;
  const service = () => new PublicContentService(spaces);

  beforeEach(() => {
    main = null;
    query = jest.fn(async (sql: string) => {
      if (/FROM feed_comments|FROM forum_comments|FROM nook_messages/.test(sql)) return { rows: comments };
      return { rows: main ? [main] : [] };
    });
    (getPool as jest.Mock).mockReturnValue({ query });
    spaces = { assertFenced: jest.fn().mockResolvedValue(undefined) };
    (trackServerEvent as jest.Mock).mockClear();
  });

  const post = (extra: any = {}) => ({
    id: ID, content: 'Paid off my card', visibility: 'global', company_name: null, is_anonymous: false, tags: ['money'],
    likes_count: 3, comments_count: 2, created_at: new Date('2026-12-01'), username: 'RisingLion7', avatar: '🦁', ...privateUser, ...extra,
  });

  it('shows a Global post with its replies, by handle and avatar, and nothing private', async () => {
    main = post();
    const r = await service().view('post', ID);
    expect(r).toMatchObject({ status: 'ok', item: { kind: 'post', content: 'Paid off my card', author: { handle: 'RisingLion7', avatar: '🦁' } } });
    if (r.status !== 'ok') throw new Error();
    expect(r.item.replies.map((x) => x.author)).toEqual([{ handle: 'QuietFox12', avatar: '🦊' }, { handle: 'Anonymous', avatar: null }]);
    expect(r.item.replies[1].parentId).toBe('c1');
    const keys = keysOf(r);
    for (const k of FORBIDDEN) expect(keys.has(k)).toBe(false);
    expect(spaces.assertFenced).toHaveBeenCalledWith(null, 'feed_posts', expect.anything(), 'Post');
    expect(trackServerEvent).toHaveBeenCalledWith('shared_view', null, { kind: 'post', id: ID });
  });

  it('keeps anonymous posts anonymous', async () => {
    main = post({ is_anonymous: true });
    const r = await service().view('post', ID);
    expect(r).toMatchObject({ status: 'ok', item: { author: { handle: 'Anonymous', avatar: null } } });
  });

  it('keeps company and Students posts for members', async () => {
    main = post({ visibility: 'company', company_name: 'Google' });
    expect(await service().view('post', ID)).toEqual({ status: 'members_only', kind: 'post' });
    main = post({ visibility: 'company', company_name: 'Students' });
    expect(await service().view('post', ID)).toEqual({ status: 'members_only', kind: 'post' });
    main = post({ visibility: 'connections' });
    expect(await service().view('post', ID)).toEqual({ status: 'members_only', kind: 'post' });
    expect(trackServerEvent).not.toHaveBeenCalled();
  });

  it.each([{ is_hidden: true }, { is_archived: true }])('treats a %o post as gone', async (extra) => {
    main = post(extra);
    await expect(service().view('post', ID)).rejects.toThrow(NotFoundException);
  });

  it('404s missing content and odd ids without querying', async () => {
    await expect(service().view('post', ID)).rejects.toThrow(NotFoundException);
    query.mockClear();
    await expect(service().view('post', 'not-a-uuid')).rejects.toThrow(NotFoundException);
    expect(query).not.toHaveBeenCalled();
  });

  const topic = (extra: any = {}) => ({
    id: ID, title: 'Night shifts', content: 'How do you sleep?', scope: 'global', company_name: null, is_anonymous: false,
    forum_name: 'Wellbeing', forum_company: null, forum_hidden: false, forum_deleted_at: null, forum_countries: [], forum_global: true,
    reaction_heard_count: 4, comments_count: 2, created_at: new Date(), username: 'TrueWolf3', avatar: '🐺', ...privateUser, ...extra,
  });

  it('shows a Global topic with its forum name', async () => {
    main = topic();
    const r = await service().view('topic', ID);
    expect(r).toMatchObject({ status: 'ok', item: { kind: 'topic', title: 'Night shifts', place: 'Wellbeing', counts: { heard: 4 } } });
    for (const k of FORBIDDEN) expect(keysOf(r).has(k)).toBe(false);
  });

  it.each([
    [{ forum_company: 'Google' }],
    [{ company_name: 'Students' }],
    [{ scope: 'local' }],
    [{ forum_countries: ['CA'] }],
    [{ forum_global: false }],
    [{ forum_global: null }],
  ])('keeps a topic in a space or limited forum for members (%o)', async (extra) => {
    main = topic(extra);
    expect(await service().view('topic', ID)).toEqual({ status: 'members_only', kind: 'topic' });
  });

  it.each([[{ is_deleted: true }], [{ forum_hidden: true }], [{ forum_deleted_at: new Date() }]])('treats a topic as gone (%o)', async (extra) => {
    main = topic(extra);
    await expect(service().view('topic', ID)).rejects.toThrow(NotFoundException);
  });

  const nook = (extra: any = {}) => ({
    id: ID, title: 'Layoffs today', description: 'Anyone else?', scope: 'global', company_name: null, is_active: true, is_locked: false,
    is_hidden: false, deleted_at: null, expires_at: new Date(Date.now() + 3600_000), hashtags: ['work'], members_count: 5, messages_count: 2,
    created_at: new Date(), creator_id: 'secret', username: 'Creator', avatar: '😀', ...extra,
  });

  it('shows an open Global Nook with its creator anonymous', async () => {
    main = nook();
    const r = await service().view('nook', ID);
    expect(r).toMatchObject({ status: 'ok', item: { kind: 'nook', title: 'Layoffs today', author: { handle: 'Anonymous' } } });
    expect(keysOf(r).has('creator_id')).toBe(false);
  });

  it.each([[{ expires_at: new Date(Date.now() - 1000) }], [{ is_locked: true }], [{ is_active: false }], [{ deleted_at: new Date() }]])(
    'treats a closed Nook as gone (%o)',
    async (extra) => {
      main = nook(extra);
      await expect(service().view('nook', ID)).rejects.toThrow(NotFoundException);
    },
  );

  it('keeps company Nooks, and any scope but Global, for members', async () => {
    main = nook({ scope: 'company', company_name: 'Google' });
    expect(await service().view('nook', ID)).toEqual({ status: 'members_only', kind: 'nook' });
    main = nook({ scope: 'students' });
    expect(await service().view('nook', ID)).toEqual({ status: 'members_only', kind: 'nook' });
  });

  it('honours the geofence for signed-out visitors', async () => {
    main = post();
    spaces.assertFenced.mockRejectedValue(new NotFoundException('Post not found'));
    await expect(service().view('post', ID)).rejects.toThrow(NotFoundException);
  });

  it('drops replies to a removed message along with it', async () => {
    main = post();
    const thread = [
      { id: 'a', parent_id: null, content: 'top', created_at: new Date(), username: 'A1' },
      { id: 'b', parent_id: 'gone', content: 'reply to a removed comment', created_at: new Date(), username: 'B1' },
      { id: 'c', parent_id: 'b', content: 'deeper', created_at: new Date(), username: 'C1' },
      { id: 'd', parent_id: 'a', content: 'kept reply', created_at: new Date(), username: 'D1' },
    ];
    query.mockImplementation(async (sql: string) => ({ rows: /FROM feed_comments/.test(sql) ? thread : [main] }));
    const r = await service().view('post', ID);
    if (r.status !== 'ok') throw new Error();
    expect(r.item.replies.map((x) => x.id)).toEqual(['a', 'd']);
  });

  it('never passes on a link as an avatar', async () => {
    main = post({ avatar: '//tracker.example/p.gif' });
    const r = await service().view('post', ID);
    expect(r).toMatchObject({ status: 'ok', item: { author: { handle: 'RisingLion7', avatar: null } } });
  });

  describe('link previews', () => {
    it('does not count a preview bot as a view', async () => {
      main = post();
      await service().previewHtml('post', ID, 'https://app.affinityecho.com');
      expect(trackServerEvent).not.toHaveBeenCalled();
    });

    it('shows the title and a snippet, escaped and never indexed', async () => {
      main = topic({ title: 'Is <b>this</b> "ok"?', content: 'x'.repeat(400) });
      const html = await service().previewHtml('topic', ID, 'https://app.affinityecho.com');
      expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
      expect(html).toContain('og:title" content="Is &lt;b&gt;this&lt;/b&gt; &quot;ok&quot;?"');
      expect(html).toContain(`og:url" content="https://app.affinityecho.com/forums/${ID}"`);
      expect(html).toMatch(/og:description" content="x{159}…"/);
    });

    it('gives members-only and missing items a generic card', async () => {
      main = post({ visibility: 'company', company_name: 'Google', content: 'secret company stuff' });
      const html = await service().previewHtml('post', ID, 'https://app.affinityecho.com');
      expect(html).not.toContain('secret company stuff');
      expect(html).toContain('Shared on Affinity Echo');
      main = null;
      expect(await service().previewHtml('nook', ID, 'https://app.affinityecho.com')).toContain('Shared on Affinity Echo');
    });
  });
});

describe('helpers', () => {
  it('keeps emoji avatars and drops anything like a link', () => {
    for (const ok of ['🦊', '👩🏽‍💻', 'AB']) expect(safeAvatar(ok)).toBe(ok);
    for (const bad of ['https://x.y/a.png', '//x.y/a', '/uploads/a.png', 'data:image/png;base64,AA', 'x.y', 'a'.repeat(40), null, ''])
      expect(safeAvatar(bad as never)).toBeNull();
  });

  it('shows a handle only when not anonymous', () => {
    expect(authorOf({ is_anonymous: false, username: 'A1', avatar: null })).toEqual({ handle: 'A1', avatar: null });
    expect(authorOf({ is_anonymous: true, username: 'A1', avatar: 'x' })).toEqual({ handle: 'Anonymous', avatar: null });
    expect(authorOf({ username: null })).toEqual({ handle: 'Anonymous', avatar: null });
  });
  it('escapes HTML', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
    expect(previewPage({ title: 't', description: 'd', url: 'https://a/b' })).toContain('<link rel="canonical" href="https://a/b">');
  });
});
