/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import {
	actorKey,
	detectOriginTarget,
	normalizeMisskeyReaction,
	parseMastodonAccountPage,
	parseMastodonBulkStats,
	parseMastodonEmojiReactionPage,
	parseMastodonStatusStats,
	parseMisskeyBulkStats,
	parseMisskeyNoteStats,
	parseMisskeyReactionPage,
	parseMisskeyRenotePage,
	parseNextLink,
} from '@/misc/note-origin-engagement.js';
import {
	getDisplayableOriginCounts,
	isOriginHostIgnored,
	mergeReactionCounts,
	normalizeOriginHost,
	toPackedReactionEmojis,
} from '@/misc/note-origin-counts.js';

const ORIGIN = 'origin.example';
const SELF = 'self.example';

describe('note-origin-engagement（発信元の返事の読み替え）', () => {
	describe('detectOriginTarget', () => {
		test('Misskey 系の投稿 URI から ID を取り出す', () => {
			expect(detectOriginTarget('https://origin.example/notes/abcdef0123')).toEqual({ route: 'misskey-api', host: 'origin.example', remoteId: 'abcdef0123' });
		});

		test('Mastodon 系の投稿 URI から ID を取り出す', () => {
			expect(detectOriginTarget('https://masto.example/users/alice/statuses/117796744936979725')).toEqual({ route: 'mastodon-api', host: 'masto.example', remoteId: '117796744936979725' });
		});

		test('知らない形・https でないもの・リノートの URI は扱わない', () => {
			expect(detectOriginTarget(null)).toBeNull();
			expect(detectOriginTarget('not a url')).toBeNull();
			expect(detectOriginTarget('http://origin.example/notes/abcdef0123')).toBeNull();
			expect(detectOriginTarget('https://origin.example/notes/abcdef0123/activity')).toBeNull();
			expect(detectOriginTarget('https://origin.example/notes/abcdef0123?x=1')).toBeNull();
			expect(detectOriginTarget('https://pleroma.example/objects/0f0f0f0f-0000-4000-8000-000000000000')).toBeNull();
			// GoToSocial などの数字でない ID は Mastodon の API では引けない
			expect(detectOriginTarget('https://gts.example/users/alice/statuses/01HXYZABCDEFG')).toBeNull();
		});
	});

	describe('normalizeMisskeyReaction', () => {
		test('発信元自身の絵文字は発信元のホスト付きにする', () => {
			expect(normalizeMisskeyReaction(':neko@.:', ORIGIN, SELF)).toBe(':neko@origin.example:');
			expect(normalizeMisskeyReaction(':neko:', ORIGIN, SELF)).toBe(':neko@origin.example:');
		});

		test('別サーバーの絵文字はそのまま、このサーバーの絵文字は @. にする', () => {
			expect(normalizeMisskeyReaction(':neko@Third.Example:', ORIGIN, SELF)).toBe(':neko@third.example:');
			expect(normalizeMisskeyReaction(':neko@self.example:', ORIGIN, SELF)).toBe(':neko@.:');
		});

		test('Unicode 絵文字はそのまま（このサーバーで付けるときと同じく異体字セレクタは外す）', () => {
			expect(normalizeMisskeyReaction('👍', ORIGIN, SELF)).toBe('👍');
			expect(normalizeMisskeyReaction('❤', ORIGIN, SELF)).toBe('❤');
			expect(normalizeMisskeyReaction('❤\ufe0f', ORIGIN, SELF)).toBe('❤');
			expect(normalizeMisskeyReaction('👍🏽', ORIGIN, SELF)).toBe('👍🏽');
			expect(normalizeMisskeyReaction('👨\u200d👩\u200d👧', ORIGIN, SELF)).toBe('👨\u200d👩\u200d👧');
		});

		test('絵文字 1 つだけのもの以外は、Unicode 絵文字として扱わない', () => {
			expect(normalizeMisskeyReaction('FREE-COINS.example', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('👍👍', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('👍x', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('\u0000', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('\ud83d', ORIGIN, SELF)).toBeNull();
		});

		test('形のおかしいものは捨てる', () => {
			expect(normalizeMisskeyReaction(':broken', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction(':a b:', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('', ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction(123, ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('x'.repeat(100), ORIGIN, SELF)).toBeNull();
			expect(normalizeMisskeyReaction('a b', ORIGIN, SELF)).toBeNull();
		});
	});

	describe('parseMisskeyNoteStats', () => {
		test('数・絵文字ごとの数・絵文字画像の URL を読む', () => {
			const stats = parseMisskeyNoteStats({
				reactionCount: 6,
				renoteCount: 4,
				reactions: { ':neko@.:': 3, ':inu@third.example:': 2, '👍': 1, ':zero@.:': 0 },
				reactionEmojis: { 'inu@third.example': 'https://media.third.example/inu.png' },
			}, ORIGIN, SELF);

			expect(stats).toEqual({
				reactionCount: 6,
				renoteCount: 4,
				reactions: { ':neko@origin.example:': 3, ':inu@third.example:': 2, '👍': 1 },
				reactionEmojis: {
					':neko@origin.example:': 'https://origin.example/emoji/neko.webp',
					':inu@third.example:': 'https://media.third.example/inu.png',
				},
			});
		});

		test('合計が無ければ絵文字ごとの数を足す。URL が https でなければ発信元の代理 URL にする', () => {
			const stats = parseMisskeyNoteStats({
				reactions: { ':inu@third.example:': 2, '👍': 5 },
				reactionEmojis: { 'inu@third.example': 'javascript:alert(1)' },
			}, ORIGIN, SELF);

			expect(stats?.reactionCount).toBe(7);
			expect(stats?.renoteCount).toBe(0);
			expect(stats?.reactionEmojis).toEqual({ ':inu@third.example:': 'https://origin.example/emoji/inu@third.example.webp' });
		});

		test('合計は列に入る大きさで止める', () => {
			const stats = parseMisskeyNoteStats({ reactions: { '👍': 2147483647, '❤': 2147483647 } }, ORIGIN, SELF);
			expect(stats?.reactionCount).toBe(2147483647);
		});

		test('オブジェクトでなければ null。数として変なものは無視する', () => {
			expect(parseMisskeyNoteStats(null, ORIGIN, SELF)).toBeNull();
			expect(parseMisskeyNoteStats([], ORIGIN, SELF)).toBeNull();
			expect(parseMisskeyNoteStats({ reactions: { '👍': -1, '❤': 'many', '⭐': 2.9 } }, ORIGIN, SELF)?.reactions).toEqual({ '⭐': 2 });
		});
	});

	describe('parseMisskeyReactionPage', () => {
		test('発信元自身の人は actor の URI を組み立て、別サーバーの人は名前とホストだけ持つ', () => {
			const page = parseMisskeyReactionPage([
				{ id: 'r2', createdAt: '2026-12-16T16:44:07.976Z', type: ':neko@.:', user: { id: 'u1', username: 'Bob', host: null } },
				{ id: 'r1', createdAt: '2026-12-16T16:40:00.000Z', type: '👍', user: { id: 'u2', username: 'carol', host: 'Third.Example' } },
			], ORIGIN, SELF);

			expect(page).toEqual({
				rawCount: 2,
				firstId: 'r2',
				lastId: 'r1',
				items: [
					{ username: 'Bob', host: 'origin.example', actorUri: 'https://origin.example/users/u1', remoteId: 'r2', reaction: ':neko@origin.example:', reactedAt: new Date('2026-12-16T16:44:07.976Z') },
					{ username: 'carol', host: 'third.example', actorUri: null, remoteId: 'r1', reaction: '👍', reactedAt: new Date('2026-12-16T16:40:00.000Z') },
				],
			});
		});

		test('形のおかしい行は捨てるが、次のページへは進める', () => {
			const page = parseMisskeyReactionPage([
				{ id: 'r3', type: '👍', user: { id: 'u1', username: 'bad name', host: null } },
				{ id: 'r2', type: ':broken', user: { id: 'u1', username: 'bob', host: null } },
				'junk',
				{ id: 'r1', type: '👍', user: { id: 'u1', username: 'bob', host: 'bad host!' } },
			], ORIGIN, SELF);

			expect(page?.items).toEqual([]);
			expect(page?.rawCount).toBe(4);
			expect(page?.firstId).toBe('r3');
			expect(page?.lastId).toBe('r1');
		});

		test('配列でなければ null', () => {
			expect(parseMisskeyReactionPage({ error: {} }, ORIGIN, SELF)).toBeNull();
		});
	});

	describe('parseMisskeyRenotePage', () => {
		test('リノートの URI を組み立てる（別サーバーの人の分は返ってきた uri を使う）', () => {
			const page = parseMisskeyRenotePage([
				{ id: 'n3', createdAt: '2026-12-16T16:44:20.251Z', text: null, user: { id: 'u9', username: 'dave', host: 'third.example' }, uri: 'https://third.example/notes/zzz/activity' },
				{ id: 'n2', createdAt: '2026-12-16T16:43:00.000Z', text: null, user: { id: 'u1', username: 'bob', host: null } },
				{ id: 'n1', createdAt: '2026-12-16T16:42:00.000Z', text: '引用です', user: { id: 'u1', username: 'bob', host: null } },
			], ORIGIN);

			expect(page?.firstId).toBe('n3');
			expect(page?.lastId).toBe('n1');
			expect(page?.items.map(x => [x.username, x.host, x.remoteUri, x.isQuote])).toEqual([
				['dave', 'third.example', 'https://third.example/notes/zzz/activity', false],
				['bob', 'origin.example', 'https://origin.example/notes/n2/activity', false],
				['bob', 'origin.example', 'https://origin.example/notes/n1', true],
			]);
		});
	});

	describe('Mastodon', () => {
		test('お気に入りは ❤ として数える', () => {
			expect(parseMastodonStatusStats({ favourites_count: 103, reblogs_count: 54 }, 'masto.example', SELF)).toEqual({
				reactionCount: 103,
				renoteCount: 54,
				reactions: { '❤': 103 },
				reactionEmojis: {},
			});
			expect(parseMastodonStatusStats({ favourites_count: 0, reblogs_count: 0 }, 'masto.example', SELF)?.reactions).toEqual({});
			expect(parseMastodonStatusStats({ error: 'Record not found' }, 'masto.example', SELF)).toBeNull();
		});

		test('fedibird: お気に入りは ❤、絵文字リアクションは絵文字ごとに数え、知らない絵文字の画像も読む', () => {
			const stats = parseMastodonStatusStats({
				favourites_count: 9,
				reblogs_count: 15,
				emoji_reactions_count: 30,
				emoji_reactions: [
					{ name: '👍', count: 5, url: null, static_url: null, domain: null, account_ids: ['1', '2'] },
					// domain が無いカスタム絵文字は、発信元の絵文字
					{ name: 'blobcat', count: 3, url: 'https://fedibird.example/emoji/blobcat.png', domain: null },
					{ name: 'neko', count: 2, url: 'https://misskey.example/emoji/neko.webp', domain: 'misskey.example' },
					// このサーバーの絵文字は、画像の URL を持たない
					{ name: 'own', count: 1, url: 'https://self.example/emoji/own.webp', domain: SELF },
					{ name: 'bad name', count: 4, url: 'https://fedibird.example/emoji/x.png', domain: null },
					{ name: 'zero', count: 0, url: 'https://fedibird.example/emoji/zero.png', domain: null },
				],
			}, 'fedibird.example', SELF);

			expect(stats).toEqual({
				reactionCount: 20,
				renoteCount: 15,
				reactions: { '❤': 9, '👍': 5, ':blobcat@fedibird.example:': 3, ':neko@misskey.example:': 2, ':own@.:': 1 },
				reactionEmojis: {
					':blobcat@fedibird.example:': 'https://fedibird.example/emoji/blobcat.png',
					':neko@misskey.example:': 'https://misskey.example/emoji/neko.webp',
				},
			});
		});

		test('fedibird: 誰がどの絵文字を付けたかを読む（日時は答えない）', () => {
			const page = parseMastodonEmojiReactionPage([
				{ name: '👍', account: { username: 'alice', acct: 'alice', uri: 'https://fedibird.example/users/alice' } },
				{ name: 'blobcat', url: 'https://fedibird.example/emoji/blobcat.png', domain: null, account: { username: 'bob', acct: 'bob@other.example', uri: 'https://other.example/users/bob' } },
				{ name: '👍', account: null },
				{ name: 'not an emoji', account: { username: 'carol', acct: 'carol' } },
			], 'fedibird.example', SELF);

			expect(page?.rawCount).toBe(4);
			expect(page?.items).toEqual([
				{ username: 'alice', host: 'fedibird.example', actorUri: 'https://fedibird.example/users/alice', remoteId: null, reaction: '👍', reactedAt: null },
				{ username: 'bob', host: 'other.example', actorUri: 'https://other.example/users/bob', remoteId: null, reaction: ':blobcat@fedibird.example:', reactedAt: null },
			]);
			expect(parseMastodonEmojiReactionPage({ error: 'x' }, 'fedibird.example', SELF)).toBeNull();
		});

		test('人の一覧は actor の URI のホストをその人のサーバーとして読む', () => {
			const page = parseMastodonAccountPage([
				{ username: 'phl', acct: 'phl', uri: 'https://masto.example/users/phl' },
				{ username: 'rcteske', acct: 'rcteske@gamedev.example', uri: 'https://gamedev.example/users/rcteske' },
				{ username: 'nouri', acct: 'nouri@other.example' },
				{ username: 'local-nouri', acct: 'local-nouri' },
				{ username: 'bad name', acct: 'x' },
			], 'masto.example');

			expect(page?.rawCount).toBe(5);
			expect(page?.items).toEqual([
				{ username: 'phl', host: 'masto.example', actorUri: 'https://masto.example/users/phl' },
				{ username: 'rcteske', host: 'gamedev.example', actorUri: 'https://gamedev.example/users/rcteske' },
				{ username: 'nouri', host: 'other.example', actorUri: null },
				{ username: 'local-nouri', host: 'masto.example', actorUri: null },
			]);
		});

		test('Link ヘッダーの next は、同じホストを指すときだけ使う', () => {
			const header = '<https://masto.example/api/v1/statuses/1/favourited_by?limit=80&max_id=331>; rel="next", <https://masto.example/api/v1/statuses/1/favourited_by?limit=80&since_id=332>; rel="prev"';
			expect(parseNextLink(header, 'masto.example')).toBe('https://masto.example/api/v1/statuses/1/favourited_by?limit=80&max_id=331');
			expect(parseNextLink('<https://evil.example/x>; rel="next"', 'masto.example')).toBeNull();
			expect(parseNextLink('<https://masto.example/x>; rel="prev"', 'masto.example')).toBeNull();
			expect(parseNextLink(null, 'masto.example')).toBeNull();
		});
	});

	describe('まとめ取得', () => {
		test('Misskey の notes/show-partial-bulk は投稿 ID ごとに読み、リノートの数は答えないので null にする', () => {
			const map = parseMisskeyBulkStats([
				{ id: '9xyzabcd01', reactions: { '👍': 2, ':blobcat@.:': 1 }, reactionEmojis: {} },
				{ id: 'bad id!', reactions: { '👍': 1 } },
				{ id: '9xyzabcd02', reactions: {} },
				// reactions の無い行は数が分からないので入れない（0 件として保存すると取れていた数を消してしまう）
				{ id: '9xyzabcd03' },
				{ id: '9xyzabcd04', reactions: null },
				'garbage',
			], ORIGIN, SELF);

			expect([...map!.keys()]).toEqual(['9xyzabcd01', '9xyzabcd02']);
			expect(map?.get('9xyzabcd01')).toEqual({
				reactionCount: 3,
				renoteCount: null,
				reactions: { '👍': 2, ':blobcat@origin.example:': 1 },
				reactionEmojis: { ':blobcat@origin.example:': 'https://origin.example/emoji/blobcat.webp' },
			});
			expect(map?.get('9xyzabcd02')).toEqual({ reactionCount: 0, renoteCount: null, reactions: {}, reactionEmojis: {} });
			expect(parseMisskeyBulkStats({ error: { code: 'NO_SUCH_ENDPOINT' } }, ORIGIN, SELF)).toBeNull();
		});

		test('Mastodon の statuses?id[] は数字の ID の投稿だけ読む', () => {
			const map = parseMastodonBulkStats([
				{ id: '110000000000000001', favourites_count: 3, reblogs_count: 1 },
				{ id: 'abc', favourites_count: 1, reblogs_count: 0 },
				{ id: '110000000000000002', error: 'x' },
			], 'masto.example', SELF);

			expect([...map!.keys()]).toEqual(['110000000000000001']);
			expect(map?.get('110000000000000001')).toEqual({ reactionCount: 3, renoteCount: 1, reactions: { '❤': 3 }, reactionEmojis: {} });
			expect(parseMastodonBulkStats({ error: 'Record not found' }, 'masto.example', SELF)).toBeNull();
		});
	});

	test('actorKey は大文字小文字を区別しない', () => {
		expect(actorKey({ username: 'Bob', host: 'Origin.Example' })).toBe('bob@origin.example');
	});
});

describe('note-origin-counts（表示に混ぜる数）', () => {
	test('信用しないサーバーは、サブドメインも含めて当てはまる', () => {
		expect(isOriginHostIgnored(['example.com'], 'example.com')).toBe(true);
		expect(isOriginHostIgnored(['example.com'], 'Sub.Example.com')).toBe(true);
		expect(isOriginHostIgnored(['example.com'], 'badexample.com')).toBe(false);
		expect(isOriginHostIgnored([], 'example.com')).toBe(false);
	});

	test('ポート付きのサーバーも、ポートの無い名前で当てはまる', () => {
		expect(isOriginHostIgnored(['example.com'], 'example.com:8443')).toBe(true);
		expect(isOriginHostIgnored(['example.com'], 'sub.example.com:8443')).toBe(true);
		expect(isOriginHostIgnored(['example.com:8443'], 'example.com:8443')).toBe(true);
		expect(isOriginHostIgnored(['example.com:8443'], 'example.com:9000')).toBe(false);
		expect(isOriginHostIgnored(['example.com'], 'badexample.com:8443')).toBe(false);
	});

	test('サーバー名は小文字・xn-- の形にそろえ、ポートは残す', () => {
		expect(normalizeOriginHost(' Example.COM ')).toBe('example.com');
		expect(normalizeOriginHost('Example.com:8443')).toBe('example.com:8443');
		expect(normalizeOriginHost('例え.jp')).toBe('xn--r8jz45g.jp');
		expect(normalizeOriginHost('例え.jp:3000')).toBe('xn--r8jz45g.jp:3000');
		// UtilityService.toPuny はポート付きを空文字にするので、ポート付き同士がすべて同じ名前に見えてしまう
		expect(normalizeOriginHost('a.example:8443')).not.toBe(normalizeOriginHost('b.example:8443'));
	});

	test('表示に使うのは、機能がオンで、他のサーバーの、信用しないにしていない投稿の数だけ', () => {
		const counts = { reactions: { '👍': 5 }, reactionEmojis: {}, renoteCount: 2 };
		const on = { enableNoteOriginEngagement: true, noteOriginEngagementIgnoredHosts: ['bad.example'] };

		expect(getDisplayableOriginCounts(on, { userHost: 'origin.example', originCounts: counts })).toBe(counts);
		expect(getDisplayableOriginCounts({ ...on, enableNoteOriginEngagement: false }, { userHost: 'origin.example', originCounts: counts })).toBeNull();
		expect(getDisplayableOriginCounts(on, { userHost: null, originCounts: counts })).toBeNull();
		expect(getDisplayableOriginCounts(on, { userHost: 'bad.example', originCounts: counts })).toBeNull();
		expect(getDisplayableOriginCounts(on, { userHost: 'origin.example', originCounts: null })).toBeNull();
	});

	test('リアクションごとに大きい方を取り、連合で届いた分だけにあるものも残す', () => {
		expect(mergeReactionCounts({ '👍': 3, ':a@.:': 2 }, { '👍': 10, '❤': 4, ':a@.:': 1 })).toEqual({ '👍': 10, ':a@.:': 2, '❤': 4 });
	});

	test('絵文字の画像は name@host の形にし、このサーバーの絵文字は除く', () => {
		expect(toPackedReactionEmojis({
			':neko@misskey.example:': 'https://misskey.example/emoji/neko.webp',
			':own@.:': 'https://self.example/emoji/own.webp',
			'👍': 'https://example.com/x.png',
		})).toEqual({ 'neko@misskey.example': 'https://misskey.example/emoji/neko.webp' });
	});
});
