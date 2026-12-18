/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import type * as Redis from 'ioredis';
import { IsNull } from 'typeorm';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { WebfingerService } from '@/core/WebfingerService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { ApResolverService } from '@/core/activitypub/ApResolverService.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';
import { NoteOriginActorService } from '@/core/NoteOriginActorService.js';
import { NoteOriginEngagementHealthService } from '@/core/NoteOriginEngagementHealthService.js';
import { NoteOriginEngagementMetricsService } from '@/core/NoteOriginEngagementMetricsService.js';
import { StatusError } from '@/misc/status-error.js';
import { detectOriginTarget } from '@/misc/note-origin-engagement.js';
import { allSettled } from '@/misc/promise-tracker.js';
import { FeaturedService } from '@/core/FeaturedService.js';
import { HanamiMetricsTimelineHealthService } from '@/core/hanami/HanamiMetricsTimelineHealthService.js';
import type {
	MiMeta,
	MiNote,
	MiUser,
	NoteOriginEngagementsRepository,
	NoteOriginReactionsRepository,
	NoteOriginRenotesRepository,
	NoteReactionsRepository,
	NotesRepository,
	UserProfilesRepository,
	UsersRepository,
} from '@/models/_.js';
import { DI } from '@/di-symbols.js';

type FakeReply = { status: number; json: unknown; link?: string };

describe('NoteOriginEngagementService', () => {
	let app: TestingModule;
	let service: NoteOriginEngagementService;
	let actorService: NoteOriginActorService;
	let metricsService: NoteOriginEngagementMetricsService;
	let idService: IdService;
	let redis: Redis.Redis;
	let meta: MiMeta;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let notesRepository: NotesRepository;
	let noteReactionsRepository: NoteReactionsRepository;
	let engagementsRepository: NoteOriginEngagementsRepository;
	let originReactionsRepository: NoteOriginReactionsRepository;
	let originRenotesRepository: NoteOriginRenotesRepository;
	let apPersonService: ApPersonService;
	let selfHost: string;

	/** 発信元への通信の記録と、URL ごとの返事 */
	let requests: { url: string; body: Record<string, unknown> | null; redirect: string | undefined }[];
	let replies: (url: string, body: Record<string, unknown> | null) => FakeReply | undefined | Promise<FakeReply | undefined>;
	/** resolvePerson が「相手サーバーから取ってきた」ことにする人（actor の URI → 名前とホスト） */
	let directory: Map<string, { username: string; host: string }>;

	async function createUser(username: string, host: string | null, uri: string | null = null): Promise<MiUser> {
		const user = await usersRepository
			.insert({ id: idService.gen(), username, usernameLower: username.toLowerCase(), host, uri })
			.then(x => usersRepository.findOneByOrFail(x.identifiers[0]));
		await userProfilesRepository.insert({ userId: user.id });
		return user;
	}

	async function createNote(user: MiUser, uri: string | null, extra: Partial<MiNote> = {}): Promise<MiNote> {
		const id = idService.gen();
		await notesRepository.insert({ id, userId: user.id, userHost: user.host, visibility: 'public', text: 'note', uri, ...extra });
		return await notesRepository.findOneByOrFail({ id });
	}

	/** 投稿から agoMs たった投稿（裏の定期取得は投稿の時刻で時期を決める） */
	async function createNoteAgo(user: MiUser, uri: string, agoMs: number, extra: Partial<MiNote> = {}): Promise<MiNote> {
		const id = idService.gen(Date.now() - agoMs);
		await notesRepository.insert({ id, userId: user.id, userHost: user.host, visibility: 'public', text: 'note', uri, ...extra });
		return await notesRepository.findOneByOrFail({ id });
	}

	async function waitListSettled(noteId: string): Promise<void> {
		await vi.waitFor(async () => {
			const row = await engagementsRepository.findOneByOrFail({ noteId });
			expect(row.listStatus).not.toBe('syncing');
		}, { timeout: 10000, interval: 50 });
	}

	/** 裏で進んでいる一覧の取得と、そのあとの人の登録が終わるのを待つ */
	async function settle(): Promise<void> {
		// 一覧の取得が終わると人の登録が始まるので、何度か待つ
		for (let i = 0; i < 3; i++) await allSettled();
	}

	/** 発信元から取った一覧の行（まだ人を結び付けていないもの） */
	function originReactionRow(noteId: string, username: string, host: string, actorUri: string | null = null) {
		return {
			id: idService.gen(), noteId, userId: null, username, host, remoteKey: `${username.toLowerCase()}@${host}`,
			remoteId: null, actorUri, reaction: '👍', route: 'misskey-api' as const, reactedAt: null, fetchedAt: new Date(),
		};
	}

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		})
			// 計測の定期処理は要らない（activitypub のテストと同じ）
			.overrideProvider(HanamiMetricsTimelineHealthService).useValue({})
			.compile();

		// NoteEntityService などは onModuleInit で依存を引くので、init まで通す
		await app.init();
		app.enableShutdownHooks();

		service = app.get(NoteOriginEngagementService);
		actorService = app.get(NoteOriginActorService);
		metricsService = app.get(NoteOriginEngagementMetricsService);
		idService = app.get(IdService);
		redis = app.get(DI.redis);
		meta = app.get(DI.meta);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
		notesRepository = app.get(DI.notesRepository);
		noteReactionsRepository = app.get(DI.noteReactionsRepository);
		engagementsRepository = app.get(DI.noteOriginEngagementsRepository);
		originReactionsRepository = app.get(DI.noteOriginReactionsRepository);
		originRenotesRepository = app.get(DI.noteOriginRenotesRepository);
		apPersonService = app.get(ApPersonService);
		selfHost = new URL(app.get(DI.config).url).host;
	});

	beforeEach(() => {
		requests = [];
		replies = () => undefined;
		directory = new Map();
		meta.enableNoteOriginEngagement = true;
		meta.enableNoteOriginEngagementSweep = true;
		meta.noteOriginEngagementRankingWeight = 0.5;
		meta.noteOriginEngagementIgnoredHosts = [];
		// 裏で一覧も取るのは、それを確かめるテストでだけ（ほかのテストでは、数の取得だけを見る）
		meta.noteOriginEngagementListThreshold = 0;
		meta.noteOriginEngagementDailyNewUsers = 1000;
		meta.noteOriginEngagementListRetentionDays = 30;
		// 直近 24 時間に登録を試した人数は、プロセスの中に 10 秒覚えている。前のテストの分を持ち越さない
		(actorService as unknown as { attemptsCache: unknown }).attemptsCache = null;
		// 新しく作った DB の既定値は「連合しない」なので、連合する設定にしておく
		meta.federation = 'all';
		meta.blockedHosts = [];

		vi.spyOn(app.get(HttpRequestService), 'send').mockImplementation(async (url, args) => {
			const body = typeof args?.body === 'string' ? JSON.parse(args.body) as Record<string, unknown> : null;
			requests.push({ url, body, redirect: args?.redirect });
			// Misskey の一覧は、2 ページ目（untilId 付き）を空で返す
			if (body?.untilId != null) return { url, status: 200, json: async () => [], headers: new Headers() } as never;
			const reply = await replies(url, body);
			if (reply == null) throw new Error(`unexpected request: ${url}`);
			return {
				url,
				status: reply.status,
				json: async () => reply.json,
				headers: new Headers(reply.link != null ? { link: reply.link } : {}),
			} as never;
		});

		vi.spyOn(app.get(FederatedInstanceService), 'fetch').mockResolvedValue(null);

		vi.spyOn(app.get(WebfingerService), 'webfinger').mockImplementation(async (acct: string) => {
			const [username, host] = acct.split('@');
			return { links: [{ rel: 'self', type: 'application/activity+json', href: `https://${host}/users/${username}` }] } as never;
		});

		vi.spyOn(apPersonService, 'resolvePerson').mockImplementation(async (uri: string) => {
			const entry = directory.get(uri);
			if (entry == null) throw new Error(`unknown actor: ${uri}`);
			return await createUser(entry.username, entry.host, uri) as never;
		});
	});

	afterEach(async () => {
		// 裏で進んでいる取得・登録を、次のテストに持ち越さない
		await settle();
		vi.restoreAllMocks();
		await originReactionsRepository.createQueryBuilder().delete().execute();
		await originRenotesRepository.createQueryBuilder().delete().execute();
		await engagementsRepository.createQueryBuilder().delete().execute();
		await noteReactionsRepository.createQueryBuilder().delete().execute();
		await notesRepository.createQueryBuilder().delete().execute();
		await userProfilesRepository.createQueryBuilder().delete().execute();
		await usersRepository.createQueryBuilder().delete().execute();
		// keys() のパターンには接頭辞が自動では付かないので、自分で付けて探し、del() に渡す前に外す
		const prefix = redis.options.keyPrefix ?? '';
		const keys = [
			...await redis.keys(`${prefix}lock:noteOriginEngagementList:*`),
			...await redis.keys(`${prefix}lock:noteOriginEngagementSweep`),
			...await redis.keys(`${prefix}noteOriginEngagement:*`),
			...await redis.keys(`${prefix}featuredOriginNotesRanking:*`),
			...await redis.keys(`${prefix}featured*NotesScoresCache`),
		].map(x => x.slice(prefix.length));
		if (keys.length > 0) await redis.del(...keys);
	});

	afterAll(async () => {
		await app.close();
	});

	test('このサーバーの投稿には取りに行かない', async () => {
		const alice = await createUser('alice', null);
		const note = await createNote(alice, null);

		const view = await service.get(note, { syncLists: true });

		expect(view.state).toBe('notApplicable');
		expect(requests).toEqual([]);
	});

	test('管理画面で止めていれば取りに行かない', async () => {
		const author = await createUser('author', 'off.example');
		const note = await createNote(author, 'https://off.example/notes/abcdefgh01');
		meta.enableNoteOriginEngagement = false;

		const view = await service.get(note, { syncLists: true });

		expect(view.state).toBe('disabled');
		expect(requests).toEqual([]);
	});

	test('Misskey 系: 数と一覧を発信元の API から取り、経路を残す。連合で届いている分は持たない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/note000001');

		// carol は既に登録済み、dave と frank は連合で反応が届いている
		const carol = await createUser('carol', 'third.example', 'https://third.example/users/carol');
		const dave = await createUser('dave', 'origin.example', 'https://origin.example/users/d0');
		const frank = await createUser('frank', 'origin.example', 'https://origin.example/users/f0');
		await noteReactionsRepository.insert({ id: idService.gen(), noteId: note.id, userId: dave.id, reaction: '👍' });
		await createNote(frank, 'https://origin.example/notes/rn000003/activity', { renoteId: note.id, text: null });

		directory.set('https://origin.example/users/b0', { username: 'bob', host: 'origin.example' });
		meta.blockedHosts = ['blocked.example'];

		replies = (url, body) => {
			if (url === 'https://origin.example/api/notes/show') {
				expect(body).toEqual({ noteId: 'note000001' });
				return { status: 200, json: { reactionCount: 5, renoteCount: 3, reactions: { ':neko@.:': 3, '👍': 2 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') {
				return {
					status: 200, json: [
						{ id: 'r4', createdAt: '2026-12-16T10:04:00.000Z', type: ':neko@.:', user: { id: 'b0', username: 'bob', host: null } },
						{ id: 'r3', createdAt: '2026-12-16T10:03:00.000Z', type: '👍', user: { id: 'c9', username: 'carol', host: 'third.example' } },
						{ id: 'r2', createdAt: '2026-12-16T10:02:00.000Z', type: '👍', user: { id: 'd0', username: 'dave', host: null } },
						{ id: 'r1', createdAt: '2026-12-16T10:01:00.000Z', type: ':neko@.:', user: { id: 'e9', username: 'erin', host: 'blocked.example' } },
						// このサーバーの人を名乗る行は、発信元の言い分では持たない
						{ id: 'r0', createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: 'l9', username: 'local', host: selfHost } },
					],
				};
			}
			if (url === 'https://origin.example/api/notes/renotes') {
				return {
					status: 200, json: [
						{ id: 'rn000001', createdAt: '2026-12-16T11:00:00.000Z', text: null, user: { id: 'b0', username: 'bob', host: null } },
						{ id: 'q9', createdAt: '2026-12-16T10:30:00.000Z', text: '引用', uri: 'https://third.example/notes/q1', user: { id: 'c9', username: 'carol', host: 'third.example' } },
						{ id: 'rn000003', createdAt: '2026-12-16T10:10:00.000Z', text: null, user: { id: 'f0', username: 'frank', host: null } },
					],
				};
			}
			return undefined;
		};

		await createUser('local', null);

		const first = await service.get(note, { syncLists: true });
		expect(first.state).toBe('ok');
		expect(first.route).toBe('misskey-api');
		expect(first.reactionCount).toBe(5);
		expect(first.renoteCount).toBe(3);
		expect(first.reactions).toEqual({ ':neko@origin.example:': 3, '👍': 2 });
		expect(first.reactionEmojis).toEqual({ ':neko@origin.example:': 'https://origin.example/emoji/neko.webp' });
		expect(first.list.status).toBe('syncing');

		await settle();

		const row = await engagementsRepository.findOneByOrFail({ noteId: note.id });
		expect(row.listStatus).toBe('done');
		expect(row.reactionListComplete).toBe(true);
		expect(row.renoteListComplete).toBe(true);
		expect(row.listSyncedAt).not.toBeNull();
		expect(row.renoteListSyncedAt).not.toBeNull();
		// 一覧を保存した時点では、bob はまだ登録できていなかった（そのあと登録して結び付けた）
		expect(row.unresolvedUserCount).toBe(1);

		const bob = await usersRepository.findOneByOrFail({ usernameLower: 'bob', host: 'origin.example' });
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(1);
		expect(vi.mocked(apPersonService.resolvePerson).mock.calls[0][2]).toEqual({ skipFeatured: true });

		const reactions = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		expect(reactions.map(x => [x.username, x.host, x.userId, x.reaction, x.route, x.reactedAt?.toISOString()])).toEqual([
			['bob', 'origin.example', bob.id, ':neko@origin.example:', 'misskey-api', '2026-12-16T10:04:00.000Z'],
			['carol', 'third.example', carol.id, '👍', 'misskey-api', '2026-12-16T10:03:00.000Z'],
		]);

		const renotes = await originRenotesRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		expect(renotes.map(x => [x.username, x.userId, x.remoteUri, x.isQuote, x.route])).toEqual([
			['bob', bob.id, 'https://origin.example/notes/rn000001/activity', false, 'misskey-api'],
			['carol', carol.id, 'https://third.example/notes/q1', true, 'misskey-api'],
		]);

		// 数が 1 ページに収まっていれば、次のページを確かめに行かない
		expect(requests.map(x => x.url)).toEqual([
			'https://origin.example/api/notes/show',
			'https://origin.example/api/notes/reactions',
			'https://origin.example/api/notes/renotes',
		]);

		// すぐもう一度開いても、発信元へは頼まない
		const requestCount = requests.length;
		const second = await service.get(note, { syncLists: true });
		expect(second.list).toMatchObject({ status: 'done', unresolvedUserCount: 0, resolving: false });
		expect(requests.length).toBe(requestCount);

		// リダイレクトには従わない（飛ばされた先へ頼みごとを送り直さない）
		expect(requests.every(x => x.redirect === 'manual')).toBe(true);

		// bob のリアクションが連合で届いたら、参考の行は消えて正規の方が残る
		await app.get(ReactionService).create(bob, note, '👍');
		await vi.waitFor(async () => {
			expect(await originReactionsRepository.countBy({ noteId: note.id, userId: bob.id })).toBe(0);
		}, { timeout: 5000, interval: 50 });
		expect(await originReactionsRepository.countBy({ noteId: note.id, userId: carol.id })).toBe(1);

		// carol の引用が連合で届いたら、参考の行は消える
		await app.get(NoteCreateService).create(carol, { renote: note, text: '引用', uri: 'https://third.example/notes/q1', createdAt: new Date() });
		await vi.waitFor(async () => {
			expect(await originRenotesRepository.countBy({ noteId: note.id, userId: carol.id })).toBe(0);
		}, { timeout: 5000, interval: 50 });
		expect(await originRenotesRepository.countBy({ noteId: note.id, userId: bob.id })).toBe(1);
	});

	test('Mastodon 系: お気に入りを ❤ として、ブーストを人だけ取る（ページは Link ヘッダーでめくる）', async () => {
		const author = await createUser('alice', 'masto.example');
		const note = await createNote(author, 'https://masto.example/users/alice/statuses/1234');

		directory.set('https://masto.example/users/ann', { username: 'ann', host: 'masto.example' });
		directory.set('https://other.example/users/ben', { username: 'ben', host: 'other.example' });

		replies = url => {
			if (url === 'https://masto.example/api/v1/statuses/1234') {
				return { status: 200, json: { favourites_count: 2, reblogs_count: 1, replies_count: 0 } };
			}
			if (url === 'https://masto.example/api/v1/statuses/1234/favourited_by?limit=80') {
				return {
					status: 200,
					json: [{ username: 'ann', acct: 'ann', uri: 'https://masto.example/users/ann' }],
					link: '<https://masto.example/api/v1/statuses/1234/favourited_by?limit=80&max_id=9>; rel="next"',
				};
			}
			if (url === 'https://masto.example/api/v1/statuses/1234/favourited_by?limit=80&max_id=9') {
				return { status: 200, json: [{ username: 'ben', acct: 'ben@other.example', uri: 'https://other.example/users/ben' }] };
			}
			if (url === 'https://masto.example/api/v1/statuses/1234/reblogged_by?limit=80') {
				return { status: 200, json: [{ username: 'ann', acct: 'ann', uri: 'https://masto.example/users/ann' }] };
			}
			return undefined;
		};

		const view = await service.get(note, { syncLists: true });
		expect(view.state).toBe('ok');
		expect(view.route).toBe('mastodon-api');
		expect(view.reactions).toEqual({ '❤': 2 });
		expect(view.renoteCount).toBe(1);

		await settle();

		const reactions = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		expect(reactions.map(x => [x.username, x.host, x.reaction, x.route, x.reactedAt])).toEqual([
			['ann', 'masto.example', '❤', 'mastodon-api', null],
			['ben', 'other.example', '❤', 'mastodon-api', null],
		]);
		expect(reactions.every(x => x.userId != null)).toBe(true);

		const renotes = await originRenotesRepository.find({ where: { noteId: note.id } });
		expect(renotes.map(x => [x.username, x.remoteUri, x.remoteKey, x.route])).toEqual([
			['ann', null, 'acct:ann@masto.example', 'mastodon-api'],
		]);
	});

	test('登録できなかった人の行は残し、間を空けてから試し直す', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/ghost00001');

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 1, renoteCount: 0, reactions: { '👍': 1 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') {
				return { status: 200, json: [{ id: 'g1', createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: 'gh', username: 'ghost', host: null } }] };
			}
			if (url === 'https://origin.example/api/notes/renotes') {
				return { status: 200, json: [] };
			}
			return undefined;
		};

		await service.get(note, { syncLists: true });
		await settle();

		// ghost は directory に居ないので登録に失敗する。行は残り、まだ登録できていない人として数える
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(1);
		const reactions = await originReactionsRepository.findBy({ noteId: note.id });
		expect(reactions.map(x => [x.username, x.userId, x.actorUri])).toEqual([['ghost', null, 'https://origin.example/users/gh']]);
		expect((await service.get(note, { syncLists: true })).list).toMatchObject({ status: 'done', unresolvedUserCount: 1, resolving: false });

		// 開き直しても、間を空けるまでは試し直さない（一時的な失敗は、1 回目なら 15 分）
		const skipKey = 'noteOriginEngagement:actorSkip:ghost@origin.example';
		const mark = JSON.parse(await redis.get(skipKey) ?? 'null') as { reason: string; count: number; until: number };
		expect(mark).toMatchObject({ reason: 'temporary', count: 1 });
		expect(mark.until).toBeGreaterThan(Date.now() + 1000 * 60 * 10);
		expect(mark.until).toBeLessThan(Date.now() + 1000 * 60 * 16);
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		await service.get(note, { syncLists: true });
		await settle();
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(1);

		// 間が空いたら試し直す。今度は相手のサーバーから取れたので、行に結び付く
		await redis.set(skipKey, JSON.stringify({ ...mark, until: Date.now() - 1 }));
		directory.set('https://origin.example/users/gh', { username: 'ghost', host: 'origin.example' });
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		await service.get(note, { syncLists: true });
		await settle();
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(2);
		expect((await originReactionsRepository.findOneByOrFail({ noteId: note.id })).userId).not.toBeNull();
		expect(await redis.exists(skipKey)).toBe(0);
		expect((await service.get(note, { syncLists: true })).list).toMatchObject({ unresolvedUserCount: 0, resolving: false });
	});

	test('未ログインの閲覧を断るサーバーには、しばらく頼まない', async () => {
		const author = await createUser('author', 'closed.example');
		const note1 = await createNote(author, 'https://closed.example/notes/closed0001');
		const note2 = await createNote(author, 'https://closed.example/notes/closed0002');

		replies = url => {
			if (url === 'https://closed.example/api/notes/show') {
				return { status: 400, json: { error: { code: 'CONTENT_RESTRICTED_BY_SERVER', message: 'Content restricted by server settings. Please sign in to view.' } } };
			}
			return undefined;
		};

		const view1 = await service.get(note1, { syncLists: true });
		expect(view1.state).toBe('restricted');
		expect(view1.detail).toBe('CONTENT_RESTRICTED_BY_SERVER');
		expect(view1.list.status).toBe('none');
		expect(requests.length).toBe(1);

		const view2 = await service.get(note2);
		expect(view2.state).toBe('restricted');
		expect(view2.detail).toBe('host declines visitors');
		expect(requests.length).toBe(1);
	});

	test('一覧だけを断るサーバーには、一覧をしばらく頼まない。数の取得は止めない', async () => {
		const author = await createUser('author', 'listless.example');
		const note1 = await createNote(author, 'https://listless.example/notes/listless01');
		const note2 = await createNote(author, 'https://listless.example/notes/listless02');

		replies = url => {
			if (url === 'https://listless.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 3, renoteCount: 0, reactions: { '👍': 3 }, reactionEmojis: {} } };
			}
			if (url === 'https://listless.example/api/notes/reactions') {
				return { status: 401, json: { error: { code: 'CREDENTIAL_REQUIRED', message: 'Credential required.' } } };
			}
			return undefined;
		};

		expect((await service.get(note1, { syncLists: true })).state).toBe('ok');
		await waitListSettled(note1.id);
		expect(await engagementsRepository.findOneByOrFail({ noteId: note1.id })).toMatchObject({ status: 'ok', listStatus: 'error', reactionCount: 3 });

		// 別の投稿: 数は取れる（「未ログインを断るサーバー」扱いにしない）。一覧は頼まない
		requests = [];
		const view2 = await service.get(note2, { syncLists: true });
		await settle();
		expect(view2).toMatchObject({ state: 'ok', reactionCount: 3, list: { status: 'none' } });
		expect(requests.map(x => x.url)).toEqual(['https://listless.example/api/notes/show']);
		expect(await redis.exists(`lock:noteOriginEngagementList:${note2.id}`)).toBe(0);
	});

	test('開いたときの一覧の取得で頼みすぎと言われたら、その相手はしばらく休む（定期取得からも外す）', async () => {
		const author = await createUser('author', 'busy.example');
		const note1 = await createNote(author, 'https://busy.example/notes/busy000001');
		const note2 = await createNote(author, 'https://busy.example/notes/busy000002');

		replies = url => {
			if (url === 'https://busy.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 3, renoteCount: 0, reactions: { '👍': 3 }, reactionEmojis: {} } };
			}
			if (url === 'https://busy.example/api/notes/reactions') return { status: 429, json: null };
			return undefined;
		};

		await service.get(note1, { syncLists: true });
		await waitListSettled(note1.id);
		expect(await engagementsRepository.findOneByOrFail({ noteId: note1.id })).toMatchObject({ status: 'ok', listStatus: 'error' });
		expect((await service.getSweepHostStates()).map(x => [x.host, x.reason])).toEqual([['busy.example', 'rateLimited']]);

		// 別の投稿を開いても、一覧は頼まない
		requests = [];
		await service.get(note2, { syncLists: true });
		await settle();
		expect(requests.map(x => x.url)).toEqual(['https://busy.example/api/notes/show']);
	});

	test('全部を取り直す途中で持ち時間・頼みごとの上限が尽きても、前に取れていた行は消さない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/partial001');
		// 前に取り切れていた一覧（古い 3 人）。発信元の数が減ったので、次は全部を取り直す
		await engagementsRepository.insert({
			noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(),
			reactionCount: 150, renoteCount: 0, reactions: { '👍': 150 }, reactionEmojis: {},
			listStatus: 'done', listSyncedAt: new Date(Date.now() - 1000 * 60 * 60), reactionListComplete: true, listReactionCount: 160, reactionListCursor: 'old3',
		});
		await originReactionsRepository.insert(['old1', 'old2', 'old3'].map(name => originReactionRow(note.id, name, 'origin.example')));

		// 新しい方から 100 件（1 ページぶん）を返す。まだ続きがある
		replies = url => {
			if (url !== 'https://origin.example/api/notes/reactions') return undefined;
			return {
				status: 200,
				json: Array.from({ length: 100 }, (_, i) => ({ id: `new${String(999 - i).padStart(3, '0')}`, createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: `u${i}`, username: `new${i}`, host: null } })),
			};
		};

		// 1 ページ取ったところで、頼みごとの上限が尽きる
		const internals = service as unknown as {
			acquireListLock(noteId: string): Promise<string | null>;
			syncLists(note: { id: string; uri: string | null }, target: unknown, token: string, state: unknown, opts: { scope: { reactions: boolean; renotes: boolean }; deadline: number; budget: { left: number; used: number } }): Promise<{ ok: boolean; rows: number }>;
		};
		const token = (await internals.acquireListLock(note.id))!;
		const result = await internals.syncLists(note, detectOriginTarget(note.uri), token, await engagementsRepository.findOneByOrFail({ noteId: note.id }), {
			scope: { reactions: true, renotes: false },
			deadline: Date.now() + 60000,
			budget: { left: 1, used: 0 },
		});

		expect(result).toMatchObject({ ok: true, rows: 100 });
		expect(requests.map(x => x.body?.untilId ?? null)).toEqual([null]);
		// 前の 3 人は残り、取れた 100 人が足される
		const names = (await originReactionsRepository.findBy({ noteId: note.id })).map(x => x.username);
		expect(names).toHaveLength(103);
		expect(names).toEqual(expect.arrayContaining(['old1', 'old2', 'old3', 'new0', 'new99']));
		// 取り切れていないので、次の回に最初から取り直す（発信元の数より少ないままにしておく）
		expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({
			listStatus: 'done', reactionListComplete: false, listReactionCount: 100, reactionListCursor: null,
		});
		expect(await redis.exists(`lock:noteOriginEngagementList:${note.id}`)).toBe(0);
	});

	test('取り直しに失敗しても、前に取れていた数は残す', async () => {
		const author = await createUser('author', 'flaky.example');
		const note = await createNote(author, 'https://flaky.example/notes/flaky00001');

		replies = () => ({ status: 200, json: { reactionCount: 7, renoteCount: 2, reactions: { '👍': 7 } } });
		expect((await service.get(note)).reactionCount).toBe(7);

		await engagementsRepository.update({ noteId: note.id }, { fetchedAt: new Date(Date.now() - 1000 * 60 * 60) });
		replies = () => ({ status: 502, json: null });

		const view = await service.get(note);
		expect(view.state).toBe('error');
		expect(view.detail).toBe('http 502');
		expect(view.reactionCount).toBe(7);
		expect(view.reactions).toEqual({ '👍': 7 });
	});

	test('まだ登録できていなかった人の参考の行も、本人の反応が連合で届いたら名前で見つけて消す', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/late000001');
		await originReactionsRepository.insert({
			id: idService.gen(), noteId: note.id, userId: null, username: 'Gina', host: 'origin.example', remoteKey: 'gina@origin.example',
			remoteId: 'g1', reaction: '👍', route: 'misskey-api', reactedAt: null, fetchedAt: new Date(),
		});
		await originRenotesRepository.insert({
			id: idService.gen(), noteId: note.id, userId: null, username: 'Gina', host: 'origin.example', remoteKey: 'acct:gina@origin.example',
			remoteUri: null, isQuote: false, route: 'mastodon-api', renotedAt: null, fetchedAt: new Date(),
		});
		// 名前が同じでも、別のサーバーの人の行は消さない
		await originReactionsRepository.insert({
			id: idService.gen(), noteId: note.id, userId: null, username: 'gina', host: 'other.example', remoteKey: 'gina@other.example',
			remoteId: 'g2', reaction: '👍', route: 'misskey-api', reactedAt: null, fetchedAt: new Date(),
		});

		const gina = await createUser('Gina', 'origin.example', 'https://origin.example/users/g0');
		await app.get(ReactionService).create(gina, note, '👍');
		await app.get(NoteCreateService).create(gina, { renote: note, uri: 'https://origin.example/notes/late-rn/activity', createdAt: new Date() });

		await vi.waitFor(async () => {
			expect(await originReactionsRepository.countBy({ noteId: note.id, host: 'origin.example' })).toBe(0);
			expect(await originRenotesRepository.countBy({ noteId: note.id })).toBe(0);
		}, { timeout: 5000, interval: 50 });
		expect(await originReactionsRepository.countBy({ noteId: note.id, host: 'other.example' })).toBe(1);
	});

	test('取り直しても、同じ人の行は同じ ID のまま（ページの境目で同じ行が 2 度出ない）', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/stable0001');

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 2, renoteCount: 1, reactions: { '👍': 2 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') {
				return {
					status: 200, json: [
						{ id: 's2', createdAt: '2026-12-16T10:02:00.000Z', type: '👍', user: { id: 'k0', username: 'kai', host: 'third.example' } },
						{ id: 's1', createdAt: '2026-12-16T10:01:00.000Z', type: '👍', user: { id: 'l0', username: 'lea', host: 'third.example' } },
					],
				};
			}
			if (url === 'https://origin.example/api/notes/renotes') {
				return { status: 200, json: [{ id: 'rs0001', createdAt: '2026-12-16T11:00:00.000Z', text: null, user: { id: 'k0', username: 'kai', host: 'third.example' } }] };
			}
			return undefined;
		};

		await service.get(note, { syncLists: true });
		await settle();
		const firstReactions = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		const firstRenotes = await originRenotesRepository.find({ where: { noteId: note.id } });
		expect(firstReactions.map(x => x.username)).toEqual(['kai', 'lea']);
		expect(firstRenotes.map(x => x.username)).toEqual(['kai']);

		const hourAgo = new Date(Date.now() - 1000 * 60 * 60);
		await engagementsRepository.update({ noteId: note.id }, { listSyncedAt: hourAgo, renoteListSyncedAt: hourAgo });
		requests = [];
		await service.get(note, { syncLists: true });
		await settle();
		expect(requests.map(x => x.url)).toEqual([
			'https://origin.example/api/notes/reactions',
			'https://origin.example/api/notes/renotes',
		]);

		const secondReactions = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		const secondRenotes = await originRenotesRepository.find({ where: { noteId: note.id } });
		expect(secondReactions.map(x => x.id)).toEqual(firstReactions.map(x => x.id));
		expect(secondRenotes.map(x => x.id)).toEqual(firstRenotes.map(x => x.id));
		expect(secondReactions[0].fetchedAt.getTime()).toBeGreaterThan(firstReactions[0].fetchedAt.getTime());
	});

	test('一覧の取得は、開く人ごとの 1 時間の回数を超えたら見送り、鍵も残さない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/budget0001');

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				// 回数が残っていれば、リアクションとリノートの一覧を頼む投稿
				return { status: 200, json: { reactionCount: 3, renoteCount: 2, reactions: { '👍': 3 }, reactionEmojis: {} } };
			}
			return undefined;
		};

		const hour = Math.floor(Date.now() / (1000 * 60 * 60));
		await redis.set(`noteOriginEngagement:listSyncs:user:busy-user:${hour}`, '60', 'EX', 60);

		const view = await service.get(note, { syncLists: true, requesterId: 'busy-user' });
		expect(view.state).toBe('ok');
		expect(view.list.status).toBe('none');
		expect(requests.map(x => x.url)).toEqual(['https://origin.example/api/notes/show']);
		expect(await redis.exists(`lock:noteOriginEngagementList:${note.id}`)).toBe(0);
		// 見送った回数は、監視で見えるように数えておく
		expect(await metricsService.readTotals(24)).toMatchObject({ listDeclinedBudget: 1, listDeclinedBusy: 0, statsDeclinedBudget: 0 });
	});

	test('開いた・乗せたことで発信元へ数を取りに行く回数にも、人ごとの上限がある', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/statsbudg1');

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 3, renoteCount: 0, reactions: { '👍': 3 }, reactionEmojis: {} } };
			}
			return undefined;
		};

		const hour = Math.floor(Date.now() / (1000 * 60 * 60));
		await redis.set(`noteOriginEngagement:stats:user:heavy-user:${hour}`, '300', 'EX', 60);

		// 上限に届いている人が開いても、発信元へは頼まない。取れなかった記録も残さない（次に開いたときに取る）
		const view = await service.get(note, { syncLists: true, requesterId: 'heavy-user' });
		expect(view).toMatchObject({ state: 'error', detail: 'too many on-demand requests', reactionCount: null, list: { status: 'none' } });
		expect(requests).toEqual([]);
		expect(await engagementsRepository.countBy({ noteId: note.id })).toBe(0);
		expect(await metricsService.readTotals(24)).toMatchObject({ statsDeclinedBudget: 1 });

		// ほかの人が開けば取る
		expect(await service.get(note, { requesterId: 'other-user' })).toMatchObject({ state: 'ok', reactionCount: 3 });

		// 取ってある数があれば、上限に届いている人にもそれを返す（古くても取り直さないだけ）
		await engagementsRepository.update({ noteId: note.id }, { fetchedAt: new Date(Date.now() - 1000 * 60 * 60) });
		requests = [];
		expect(await service.get(note, { requesterId: 'heavy-user' })).toMatchObject({ state: 'ok', reactionCount: 3 });
		expect(requests).toEqual([]);
	});

	test('数を取った後で連合を止めた・凍結した相手や、頼みすぎと言われて休んでいる相手には、乗せても開いても一覧を取りに行かない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/latebloc01');
		// 数は 1 分前に取れている（開いても、まだ取り直さない新しさ）
		await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(Date.now() - 1000 * 60), reactionCount: 3, renoteCount: 2, reactions: { '👍': 3 } });
		const fetchInstance = vi.mocked(app.get(FederatedInstanceService).fetch);

		const tryAll = async () => {
			expect((await service.get(note, { syncLists: true, requesterId: 'u1', trigger: 'reactionsHover' })).list.status).toBe('none');
			expect((await service.get(note, { syncLists: true, requesterId: 'u1', trigger: 'renotesHover' })).list.status).toBe('none');
			expect((await service.get(note, { syncLists: true, requesterId: 'u1' })).list.status).toBe('none');
			await settle();
			expect(requests).toEqual([]);
			expect(await redis.exists(`lock:noteOriginEngagementList:${note.id}`)).toBe(0);
		};

		// その後で、相手をブロックした
		meta.blockedHosts = ['origin.example'];
		await tryAll();

		// 相手が凍結になった（応答なしが続いたときの自動の凍結を含む）
		meta.blockedHosts = [];
		fetchInstance.mockResolvedValue({ suspensionState: 'autoSuspendedForNotResponding' } as never);
		await tryAll();

		// ほかのプロセスが「頼みすぎ」と言われて、休んでいる相手
		fetchInstance.mockResolvedValue(null);
		await redis.hset('noteOriginEngagement:sweepHosts', 'origin.example', JSON.stringify({ reason: 'rateLimited', until: Date.now() + 60000 }));
		await tryAll();

		// 休みが明ければ取りに行く
		await redis.del('noteOriginEngagement:sweepHosts');
		replies = url => {
			if (url === 'https://origin.example/api/notes/reactions') {
				return { status: 200, json: [{ id: 'lb1', createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: 'k0', username: 'kay', host: null } }] };
			}
			return undefined;
		};
		expect((await service.get(note, { syncLists: true, requesterId: 'u1', trigger: 'reactionsHover' })).list.status).toBe('syncing');
		await settle();
		expect([...new Set(requests.map(x => x.url))]).toEqual(['https://origin.example/api/notes/reactions']);
	});

	test('発信元に 1 つも無いと分かっている一覧は頼まない（リノートの数が分からないときは頼む）', async () => {
		const author = await createUser('author', 'origin.example');
		const none = await createNote(author, 'https://origin.example/notes/nolists001');
		const reactionsOnly = await createNote(author, 'https://origin.example/notes/nolists002');
		const unknownRenotes = await createNote(author, 'https://origin.example/notes/nolists003');

		const reacted = (name: string) => ({ id: `r-${name}`, createdAt: new Date().toISOString(), type: '👍', user: { id: `u-${name}`, username: name, host: null } });
		replies = (url, body) => {
			if (url === 'https://origin.example/api/notes/show') {
				if (body?.noteId === 'nolists001') return { status: 200, json: { reactionCount: 0, renoteCount: 0, reactions: {}, reactionEmojis: {} } };
				return { status: 200, json: { reactionCount: 1, renoteCount: 0, reactions: { '👍': 1 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') return { status: 200, json: [reacted(String(body?.noteId))] };
			if (url === 'https://origin.example/api/notes/renotes') return { status: 200, json: [] };
			return undefined;
		};
		meta.noteOriginEngagementDailyNewUsers = 0;

		// リアクションもリノートも無い: 数を取るだけ
		expect((await service.get(none, { syncLists: true })).list.status).toBe('none');
		await settle();
		expect(requests.map(x => x.url)).toEqual(['https://origin.example/api/notes/show']);

		// リアクションだけある: リノートの一覧は頼まない
		requests = [];
		expect((await service.get(reactionsOnly, { syncLists: true })).list.status).toBe('syncing');
		await settle();
		expect(requests.map(x => x.url)).toEqual(['https://origin.example/api/notes/show', 'https://origin.example/api/notes/reactions']);
		expect(await engagementsRepository.findOneByOrFail({ noteId: reactionsOnly.id })).toMatchObject({ listStatus: 'done', renoteListSyncedAt: null });
		// 取ったばかりなので、開き直しても頼まない
		requests = [];
		expect((await service.get(reactionsOnly, { syncLists: true })).list.status).toBe('done');
		await settle();
		expect(requests).toEqual([]);

		// リノートの数が分からない（裏のまとめ取得で数を取った投稿）: リノートの一覧も頼む
		await engagementsRepository.insert({
			noteId: unknownRenotes.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(),
			reactionCount: 1, renoteCount: null, reactions: { '👍': 1 }, reactionEmojis: {},
		});
		requests = [];
		expect((await service.get(unknownRenotes, { syncLists: true })).list.status).toBe('syncing');
		await settle();
		expect(requests.map(x => x.url)).toEqual(['https://origin.example/api/notes/reactions', 'https://origin.example/api/notes/renotes']);
	});

	test('知っている人はすぐ一覧に出し、知らない人は後から登録する。ほかの投稿の行は、その投稿が開かれたときに埋める', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/fill000001');
		const other = await createNote(author, 'https://origin.example/notes/fill000002');
		const known = await createUser('kay', 'third.example', 'https://third.example/users/kay');
		// 別の投稿の一覧にも、同じ知らない人（Zed）が出てきている
		await originReactionsRepository.insert(originReactionRow(other.id, 'Zed', 'origin.example', 'https://origin.example/users/z0'));

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 2, renoteCount: 0, reactions: { '👍': 2 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') {
				return {
					status: 200, json: [
						{ id: 'f2', createdAt: '2026-12-16T10:02:00.000Z', type: '👍', user: { id: 'z0', username: 'Zed', host: null } },
						{ id: 'f1', createdAt: '2026-12-16T10:01:00.000Z', type: '👍', user: { id: 'k9', username: 'kay', host: 'third.example' } },
					],
				};
			}
			if (url === 'https://origin.example/api/notes/renotes') return { status: 200, json: [] };
			return undefined;
		};

		// 相手のサーバーから人を取ってくるのに時間がかかっている
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		directory.set('https://origin.example/users/z0', { username: 'Zed', host: 'origin.example' });
		const resolvePerson = vi.mocked(apPersonService.resolvePerson);
		const original = resolvePerson.getMockImplementation()!;
		resolvePerson.mockImplementation(async (...args) => {
			await gate;
			return original(...args);
		});

		await service.get(note, { syncLists: true });
		await waitListSettled(note.id);

		// 登録を待たずに、行はもう保存してある。知っている人は結び付いている
		const saved = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		expect(saved.map(x => [x.username, x.userId, x.actorUri])).toEqual([
			['Zed', null, 'https://origin.example/users/z0'],
			['kay', known.id, null],
		]);
		await vi.waitFor(async () => {
			expect((await service.get(note, { syncLists: true })).list).toMatchObject({ status: 'done', unresolvedUserCount: 1, resolving: true });
		}, { timeout: 5000, interval: 50 });

		release();
		await settle();

		const zed = await usersRepository.findOneByOrFail({ usernameLower: 'zed', host: 'origin.example' });
		expect((await originReactionsRepository.findOneByOrFail({ noteId: note.id, remoteKey: 'zed@origin.example' })).userId).toBe(zed.id);
		expect((await service.get(note, { syncLists: true })).list).toMatchObject({ status: 'done', unresolvedUserCount: 0, resolving: false });

		// ほかの投稿の行は、その場では書き換えない（開くたびに広い範囲を書き換えない）。
		// その投稿が開かれたときに、相手のサーバーへ頼まずに埋まる（開かれなくても、次の定期取得で埋まる）
		expect((await originReactionsRepository.findOneByOrFail({ noteId: other.id, remoteKey: 'zed@origin.example' })).userId).toBeNull();
		expect(await actorService.startResolvingNote(other.id, { maxActors: 10, timeBudget: 10000 })).toBe(true);
		await settle();
		expect((await originReactionsRepository.findOneByOrFail({ noteId: other.id, remoteKey: 'zed@origin.example' })).userId).toBe(zed.id);
		expect(resolvePerson).toHaveBeenCalledTimes(1);
	});

	test('新しく登録する人数は 1 日の上限まで。上限が 0 なら登録しない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/cap0000001');
		const names = ['una', 'uma', 'uri'];
		for (const name of names) directory.set(`https://origin.example/users/${name}`, { username: name, host: 'origin.example' });

		replies = url => {
			if (url === 'https://origin.example/api/notes/show') {
				return { status: 200, json: { reactionCount: 3, renoteCount: 0, reactions: { '👍': 3 }, reactionEmojis: {} } };
			}
			if (url === 'https://origin.example/api/notes/reactions') {
				return { status: 200, json: names.map((name, i) => ({ id: `c${9 - i}`, createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: name, username: name, host: null } })) };
			}
			if (url === 'https://origin.example/api/notes/renotes') return { status: 200, json: [] };
			return undefined;
		};

		meta.noteOriginEngagementDailyNewUsers = 0;
		await service.get(note, { syncLists: true });
		await settle();
		expect(vi.mocked(apPersonService.resolvePerson)).not.toHaveBeenCalled();
		// 登録しなくても、行は持っている
		expect(await originReactionsRepository.countBy({ noteId: note.id, userId: IsNull() })).toBe(3);
		// 登録する相手が居ないので、「登録中」にはしない（開いている画面が、様子を見に来続けない）
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		expect(await actorService.startResolvingNote(note.id, { maxActors: 10, timeBudget: 10000 })).toBe(false);
		expect(await actorService.isResolving(note.id)).toBe(false);
		expect((await service.get(note, { syncLists: true })).list).toMatchObject({ unresolvedUserCount: 3, resolving: false });
		await settle();

		meta.noteOriginEngagementDailyNewUsers = 2;
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		await service.get(note, { syncLists: true });
		await settle();
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(2);
		expect(await originReactionsRepository.countBy({ noteId: note.id, userId: IsNull() })).toBe(1);

		// 上限に届いたあとは、開き直しても試さない（「登録中」にもしない）
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		expect((await service.get(note, { syncLists: true })).list).toMatchObject({ unresolvedUserCount: 1, resolving: false });
		await settle();
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(2);

		// 登録はしなくても、後から連合で届いて登録された人は、開いたときに結び付ける
		const late = await createUser('uri', 'origin.example', 'https://origin.example/users/uri');
		await redis.del(`noteOriginEngagement:resolveCooldown:${note.id}`);
		await service.get(note, { syncLists: true });
		await settle();
		expect((await originReactionsRepository.findOneByOrFail({ noteId: note.id, remoteKey: 'uri@origin.example' })).userId).toBe(late.id);
	});

	test('登録の失敗は理由で分ける。居ない人は長く試さず、頼みすぎと言われたサーバーは丸ごと休む', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/fail000001');
		await originReactionsRepository.insert([
			originReactionRow(note.id, 'gone', 'a.example', 'https://a.example/users/gone'),
			originReactionRow(note.id, 'down', 'b.example', 'https://b.example/users/down'),
			originReactionRow(note.id, 'busy1', 'c.example', 'https://c.example/users/busy1'),
			originReactionRow(note.id, 'busy2', 'c.example', 'https://c.example/users/busy2'),
			// 連合を止めている相手の人は、取りに行かない
			originReactionRow(note.id, 'eve', 'blocked.example', 'https://blocked.example/users/eve'),
		]);
		meta.blockedHosts = ['blocked.example'];
		const resolvePerson = vi.mocked(apPersonService.resolvePerson);
		resolvePerson.mockImplementation(async (uri: string) => {
			if (uri.includes('a.example')) throw new StatusError('404 Not Found', 404);
			if (uri.includes('c.example')) throw new StatusError('429 Too Many Requests', 429);
			throw new Error('connect ETIMEDOUT');
		});

		const summary = await actorService.resolvePending({ noteId: note.id, maxActors: 10, deadline: Date.now() + 60000, background: false });

		expect(summary).toMatchObject({ attempted: 3, registered: 0, failed: { gone: 1, temporary: 1, rateLimited: 1, refused: 0, invalid: 0, noLookup: 0 } });
		const markOf = async (key: string) => JSON.parse(await redis.get(`noteOriginEngagement:actorSkip:${key}`) ?? 'null') as { reason: string; until: number } | null;
		const DAY = 1000 * 60 * 60 * 24;
		expect(await markOf('gone@a.example')).toMatchObject({ reason: 'gone' });
		expect((await markOf('gone@a.example'))!.until).toBeGreaterThan(Date.now() + 6 * DAY);
		expect(await markOf('down@b.example')).toMatchObject({ reason: 'temporary' });
		expect((await markOf('down@b.example'))!.until).toBeLessThan(Date.now() + 1000 * 60 * 16);
		// 頼みすぎと言われたら、そのサーバーの残りの人には頼まない
		expect(resolvePerson.mock.calls.filter(x => x[0].includes('c.example')).length).toBe(1);
		expect(resolvePerson.mock.calls.some(x => x[0].includes('blocked.example'))).toBe(false);
		expect((await actorService.getPausedHosts()).map(x => [x.host, x.reason])).toEqual([['c.example', 'rateLimited']]);

		// 間を空けている人・休んでいるサーバーの人は、次の回には選ばない
		resolvePerson.mockClear();
		expect(await actorService.resolvePending({ noteId: note.id, maxActors: 10, deadline: Date.now() + 60000, background: false })).toMatchObject({ attempted: 0 });
		expect(resolvePerson).not.toHaveBeenCalled();
	});

	test('登録できない答えが続いたサーバーは、丸ごと休む（1 日の上限を使い切らせない）', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/dead000001');
		// 閉じたサーバー（名前は引けるが、誰を頼んでも「居ない」と答える）の人が 10 人と、ふつうのサーバーの人が 1 人
		await originReactionsRepository.insert([
			...Array.from({ length: 10 }, (_, i) => originReactionRow(note.id, `ghost${i}`, 'dead.example', `https://dead.example/users/ghost${i}`)),
			originReactionRow(note.id, 'live', 'live.example', 'https://live.example/users/live'),
		]);
		directory.set('https://live.example/users/live', { username: 'live', host: 'live.example' });
		const resolvePerson = vi.mocked(apPersonService.resolvePerson);
		const original = resolvePerson.getMockImplementation()!;
		resolvePerson.mockImplementation(async (...args) => {
			if (args[0].includes('dead.example')) throw new StatusError('404 Not Found', 404);
			return original(...args);
		});

		const summary = await actorService.resolvePending({ noteId: note.id, maxActors: 50, deadline: Date.now() + 60000, background: false });

		// 8 人続けて「居ない」と言われたところで、そのサーバーの残りの人には頼まない。ほかのサーバーの人は登録できる
		expect(summary).toMatchObject({ attempted: 9, registered: 1, failed: { gone: 8 } });
		expect(resolvePerson.mock.calls.filter(x => x[0].includes('dead.example')).length).toBe(8);
		expect((await actorService.getPausedHosts()).map(x => [x.host, x.reason])).toEqual([['dead.example', 'failing']]);

		// 休んでいる間は、残りの人も選ばない
		resolvePerson.mockClear();
		expect(await actorService.resolvePending({ noteId: note.id, maxActors: 50, deadline: Date.now() + 60000, background: false })).toMatchObject({ attempted: 0 });
		expect(resolvePerson).not.toHaveBeenCalled();
	});

	test('ほかの登録が、いま同じ人を取りに行っていれば重ねて取りに行かない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/claim00001');
		await originReactionsRepository.insert(originReactionRow(note.id, 'Zed', 'origin.example', 'https://origin.example/users/z0'));
		directory.set('https://origin.example/users/z0', { username: 'Zed', host: 'origin.example' });
		const resolvePerson = vi.mocked(apPersonService.resolvePerson);

		// 別の登録（別の投稿を開いた人・裏の定期取得）が取りに行っている最中
		await redis.set('noteOriginEngagement:actorClaim:zed@origin.example', '1', 'PX', 60000);
		expect(await actorService.resolvePending({ noteId: note.id, maxActors: 10, deadline: Date.now() + 60000, background: false })).toMatchObject({ attempted: 0, registered: 0 });
		expect(resolvePerson).not.toHaveBeenCalled();

		// 終われば（印が消えれば）取りに行く。終えたら印を残さない
		await redis.del('noteOriginEngagement:actorClaim:zed@origin.example');
		expect(await actorService.resolvePending({ noteId: note.id, maxActors: 10, deadline: Date.now() + 60000, background: false })).toMatchObject({ attempted: 1, registered: 1 });
		expect(await redis.exists('noteOriginEngagement:actorClaim:zed@origin.example')).toBe(0);
	});

	test('失敗した人が上位にたまっていても、その後ろの人まで登録が進む', async () => {
		const author = await createUser('author', 'origin.example');
		const notes = await Promise.all(['q1', 'q2', 'q3'].map(x => createNote(author, `https://origin.example/notes/queue000${x}`)));
		// 多くの一覧に出てくる 2 人（dead1・dead2）は、もう居ない人として間を空けている
		for (const note of notes) {
			await originReactionsRepository.insert([
				originReactionRow(note.id, 'dead1', 'origin.example', 'https://origin.example/users/dead1'),
				originReactionRow(note.id, 'dead2', 'origin.example', 'https://origin.example/users/dead2'),
			]);
		}
		await originReactionsRepository.insert(originReactionRow(notes[0].id, 'alive', 'origin.example', 'https://origin.example/users/alive'));
		for (const name of ['dead1', 'dead2']) {
			await redis.set(`noteOriginEngagement:actorSkip:${name}@origin.example`, JSON.stringify({ reason: 'gone', count: 1, until: Date.now() + 1000 * 60 * 60 }));
		}
		directory.set('https://origin.example/users/alive', { username: 'alive', host: 'origin.example' });

		// 1 回に 1 人だけ登録する設定でも、間を空けている 2 人を飛ばして alive に届く
		const summary = await actorService.resolvePending({ maxActors: 1, deadline: Date.now() + 60000, background: true });

		expect(summary).toMatchObject({ attempted: 1, registered: 1, linkedRows: 1 });
		expect(vi.mocked(apPersonService.resolvePerson).mock.calls.map(x => x[0])).toEqual(['https://origin.example/users/alive']);
	});

	test('WebFinger が使えないサーバーの人は、プロフィールのページ（/@名前）から取る', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/finger0001');
		await originReactionsRepository.insert([
			originReactionRow(note.id, 'Nia', 'nofinger.example'),
			originReactionRow(note.id, 'fake', 'nofinger.example'),
			originReactionRow(note.id, 'nobody', 'nofinger.example'),
		]);
		vi.mocked(app.get(WebfingerService).webfinger).mockRejectedValue(new StatusError('404 Not Found', 404));
		const resolve = vi.fn(async (url: string) => {
			if (url === 'https://nofinger.example/@nia') return { id: 'https://nofinger.example/users/9abc', type: 'Person', preferredUsername: 'Nia', inbox: 'https://nofinger.example/users/9abc/inbox' };
			// 名前の違う人が返ってきたら使わない
			if (url === 'https://nofinger.example/@fake') return { id: 'https://nofinger.example/users/9xyz', type: 'Person', preferredUsername: 'someone', inbox: 'https://nofinger.example/users/9xyz/inbox' };
			throw new StatusError('404 Not Found', 404);
		});
		vi.spyOn(app.get(ApResolverService), 'createResolver').mockResolvedValue({ resolve } as never);
		directory.set('https://nofinger.example/users/9abc', { username: 'Nia', host: 'nofinger.example' });

		const summary = await actorService.resolvePending({ noteId: note.id, maxActors: 10, deadline: Date.now() + 60000, background: false });

		expect(summary).toMatchObject({ attempted: 3, registered: 1, failed: { noLookup: 1, gone: 1 } });
		expect(resolve.mock.calls.map(x => x[0]).sort()).toEqual(['https://nofinger.example/@fake', 'https://nofinger.example/@nia', 'https://nofinger.example/@nobody']);
		expect(vi.mocked(apPersonService.resolvePerson).mock.calls.map(x => x[0])).toEqual(['https://nofinger.example/users/9abc']);
		const nia = await usersRepository.findOneByOrFail({ usernameLower: 'nia', host: 'nofinger.example' });
		expect((await originReactionsRepository.findOneByOrFail({ noteId: note.id, remoteKey: 'nia@nofinger.example' })).userId).toBe(nia.id);
		expect(await originReactionsRepository.countBy({ noteId: note.id, userId: IsNull() })).toBe(2);
	});

	test('カーソルを乗せたときは、乗せた方の一覧だけを取り、数の取り直しも人の登録もしない', async () => {
		const author = await createUser('author', 'origin.example');
		const note = await createNote(author, 'https://origin.example/notes/hover00001');
		// 数は裏の定期取得で 1 時間前に取ってある（開いたときなら取り直す古さ）
		await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(Date.now() - 1000 * 60 * 60), reactionCount: 1, renoteCount: null, reactions: { '👍': 1 } });
		replies = url => {
			if (url === 'https://origin.example/api/notes/reactions') {
				return { status: 200, json: [{ id: 'h1', createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: 'hv', username: 'hana', host: null } }] };
			}
			if (url === 'https://origin.example/api/notes/renotes') {
				return { status: 200, json: [{ id: 'hrn001', createdAt: '2026-12-16T11:00:00.000Z', text: null, user: { id: 'hv', username: 'hana', host: null } }] };
			}
			return undefined;
		};

		const view = await service.get(note, { syncLists: true, requesterId: 'hover-user', trigger: 'reactionsHover' });
		expect(view.list.status).toBe('syncing');
		await settle();

		expect(requests.map(x => x.url)).toEqual(['https://origin.example/api/notes/reactions']);
		expect(vi.mocked(apPersonService.resolvePerson)).not.toHaveBeenCalled();
		expect(await originReactionsRepository.countBy({ noteId: note.id })).toBe(1);
		expect(await originRenotesRepository.countBy({ noteId: note.id })).toBe(0);
		const afterReactions = await engagementsRepository.findOneByOrFail({ noteId: note.id });
		expect(afterReactions).toMatchObject({ listStatus: 'done', renoteListSyncedAt: null, listReactionCount: 1, reactionListCursor: 'h1' });
		expect(afterReactions.listSyncedAt).not.toBeNull();
		// 開いたときの回数とは別に数える
		const hour = Math.floor(Date.now() / (1000 * 60 * 60));
		expect(await redis.get(`noteOriginEngagement:listSyncs:hover:user:hover-user:${hour}`)).toBe('1');
		expect(await redis.exists(`noteOriginEngagement:listSyncs:user:hover-user:${hour}`)).toBe(0);

		// 続けて乗せても、取ったばかりなら頼まない
		requests = [];
		expect((await service.get(note, { syncLists: true, requesterId: 'hover-user', trigger: 'reactionsHover' })).list.status).toBe('done');
		expect(requests).toEqual([]);

		// リノートのボタンは、リノートしようとして乗せることが多い。発信元にもこのサーバーにも 1 つも見えていない投稿では頼まない
		expect((await service.get(note, { syncLists: true, requesterId: 'hover-user', trigger: 'renotesHover' })).list.status).toBe('done');
		await settle();
		expect(requests).toEqual([]);

		// このサーバーにリノートが届いていれば、リノートの一覧だけを取る。一覧で分かった数に、表示の数も合わせる
		await notesRepository.update({ id: note.id }, { renoteCount: 1 });
		await service.get(await notesRepository.findOneByOrFail({ id: note.id }), { syncLists: true, requesterId: 'hover-user', trigger: 'renotesHover' });
		await settle();
		expect(requests.length).toBeGreaterThan(0);
		expect(requests.every(x => x.url === 'https://origin.example/api/notes/renotes')).toBe(true);
		expect(await originRenotesRepository.countBy({ noteId: note.id })).toBe(1);
		const afterRenotes = await engagementsRepository.findOneByOrFail({ noteId: note.id });
		expect(afterRenotes.renoteCount).toBe(1);
		expect(afterRenotes.renoteListSyncedAt).not.toBeNull();
		expect(vi.mocked(apPersonService.resolvePerson)).not.toHaveBeenCalled();

		// 数の取得に失敗している投稿は、乗せただけでは取り直さない（開いたとき・裏の定期取得で取り直す）
		const failed = await createNote(author, 'https://origin.example/notes/hover00002');
		await engagementsRepository.insert({ noteId: failed.id, route: 'misskey-api', status: 'error', statusDetail: 'http 502', fetchedAt: new Date(Date.now() - 1000 * 60 * 60), reactionCount: null, renoteCount: null, reactions: {} });
		requests = [];
		expect((await service.get(failed, { syncLists: true, requesterId: 'hover-user', trigger: 'reactionsHover' })).state).toBe('error');
		await settle();
		expect(requests).toEqual([]);
	});

	describe('裏の定期取得', () => {
		const HOUR = 1000 * 60 * 60;

		test('Misskey 系: 時期が来た投稿だけをまとめて 1 回で頼み、はなみTL の人気に発信元にだけある分を足す', async () => {
			const author = await createUser('author', 'bulk.example');
			const n1 = await createNoteAgo(author, 'https://bulk.example/notes/bulk000001', 2 * HOUR, { reactions: { '👍': 2 } });
			const n2 = await createNoteAgo(author, 'https://bulk.example/notes/bulk000002', 7 * HOUR);
			// まだ 1 時間たっていない・返信・フォロワー限定は対象外
			const fresh = await createNoteAgo(author, 'https://bulk.example/notes/bulk000003', 30 * 60 * 1000);
			await createNoteAgo(author, 'https://bulk.example/notes/bulk000004', 2 * HOUR, { replyId: fresh.id });
			await createNoteAgo(author, 'https://bulk.example/notes/bulk000005', 2 * HOUR, { visibility: 'followers' });

			replies = url => {
				if (url === 'https://bulk.example/api/notes/show-partial-bulk') {
					// 2 件目は答えに無い（消された・見せない設定など）
					return { status: 200, json: [{ id: 'bulk000001', reactions: { '👍': 10, ':neko@.:': 2 }, reactionEmojis: {} }] };
				}
				return undefined;
			};

			const run = await service.sweep();

			expect(requests.map(x => [x.url, x.body])).toEqual([
				// 段階を交互に（遅い段階から）並べるので、6 時間の分が先
				['https://bulk.example/api/notes/show-partial-bulk', { noteIds: ['bulk000002', 'bulk000001'] }],
			]);
			expect(run).toMatchObject({ due: 2, checked: 2, found: 1, missing: 1, alreadyFresh: 0, requests: { bulk: 1, single: 0, failed: 0 }, credited: 10, truncated: false });

			// Misskey のまとめ取得はリノートの数を答えないので、その列は空のまま
			expect(await engagementsRepository.findOneByOrFail({ noteId: n1.id })).toMatchObject({ route: 'misskey-api', status: 'ok', reactionCount: 12, renoteCount: null, sweepStage: 1, rankingCredit: 10 });
			expect(await engagementsRepository.findOneByOrFail({ noteId: n2.id })).toMatchObject({ status: 'error', statusDetail: 'not in the bulk response', sweepStage: 2 });
			expect((await notesRepository.findOneByOrFail({ id: n1.id })).originCounts).toEqual({
				reactions: { '👍': 10, ':neko@bulk.example:': 2 },
				reactionEmojis: { ':neko@bulk.example:': 'https://bulk.example/emoji/neko.webp' },
				renoteCount: 0,
			});

			// はなみTL の人気には、発信元にだけある 10 件 × 重み 0.5 が入る（1 時間前に付いた分として少し減る）。みつけるには入らない
			const featuredService = app.get(FeaturedService);
			const hanamiScore = (await featuredService.getHanamiNotesScoresWithCache()).get(n1.id);
			expect(hanamiScore).toBeGreaterThan(4.8);
			expect(hanamiScore).toBeLessThanOrEqual(5);
			expect((await featuredService.getGlobalNotesScoresWithCache()).has(n1.id)).toBe(false);

			// 次の回は、時期が来た投稿が無いので頼まない
			requests = [];
			expect(await service.sweep()).toMatchObject({ due: 0, checked: 0 });
			expect(requests).toEqual([]);

			// 重みを 0 にする・信用しないサーバーにすると、はなみTL の人気からもすぐ外れる
			meta.noteOriginEngagementRankingWeight = 0;
			expect((await featuredService.getHanamiNotesScoresWithCache()).has(n1.id)).toBe(false);
			meta.noteOriginEngagementRankingWeight = 0.5;
			meta.noteOriginEngagementIgnoredHosts = ['bulk.example'];
			expect((await featuredService.getHanamiNotesScoresWithCache()).has(n1.id)).toBe(false);
		});

		test('Mastodon 系: まとめ取得でお気に入り・ブースト・絵文字リアクションを取る', async () => {
			const author = await createUser('author', 'masto.example');
			const note = await createNoteAgo(author, 'https://masto.example/users/author/statuses/110000000000000001', 2 * HOUR);

			replies = url => {
				if (url.startsWith('https://masto.example/api/v1/statuses?')) {
					return { status: 200, json: [{ id: '110000000000000001', favourites_count: 4, reblogs_count: 3, emoji_reactions: [{ name: '👍', count: 2, url: null, domain: null }] }] };
				}
				return undefined;
			};

			const run = await service.sweep();

			expect(requests.map(x => [x.url, x.body])).toEqual([['https://masto.example/api/v1/statuses?id%5B%5D=110000000000000001', null]]);
			expect(run).toMatchObject({ checked: 1, found: 1, requests: { bulk: 1, single: 0 } });
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ route: 'mastodon-api', status: 'ok', reactionCount: 6, renoteCount: 3, sweepStage: 1 });
			expect((await notesRepository.findOneByOrFail({ id: note.id })).originCounts).toEqual({ reactions: { '❤': 4, '👍': 2 }, reactionEmojis: {}, renoteCount: 3 });
		});

		test('まとめ取得が無いサーバーは、こちらに反応がある投稿だけ 1 件ずつ頼む', async () => {
			const author = await createUser('author', 'old.example');
			const withSignal = await createNoteAgo(author, 'https://old.example/notes/old0000001', 2 * HOUR, { reactions: { '👍': 1 } });
			const quiet = await createNoteAgo(author, 'https://old.example/notes/old0000002', 2 * HOUR);

			replies = (url, body) => {
				if (url === 'https://old.example/api/notes/show-partial-bulk') return { status: 400, json: { error: { code: 'NO_SUCH_ENDPOINT' } } };
				if (url === 'https://old.example/api/notes/show') {
					expect(body).toEqual({ noteId: 'old0000001' });
					return { status: 200, json: { reactionCount: 5, renoteCount: 1, reactions: { '👍': 5 }, reactionEmojis: {} } };
				}
				return undefined;
			};

			expect(await service.sweep()).toMatchObject({ due: 2, found: 0, requests: { bulk: 1, single: 0, failed: 1 } });
			expect((await service.getSweepHostStates()).map(x => [x.host, x.reason])).toEqual([['old.example', 'noBulk']]);

			expect(await service.sweep()).toMatchObject({ due: 1, found: 1, requests: { bulk: 0, single: 1, failed: 0 } });
			expect(await engagementsRepository.findOneByOrFail({ noteId: withSignal.id })).toMatchObject({ status: 'ok', reactionCount: 5, renoteCount: 1, sweepStage: 1, rankingCredit: 4 });
			expect(await engagementsRepository.findOneBy({ noteId: quiet.id })).toBeNull();
			expect(requests.map(x => x.url)).toEqual([
				'https://old.example/api/notes/show-partial-bulk',
				'https://old.example/api/notes/show',
			]);
		});

		test('ログインを求めるサーバー・頼みすぎと言われたサーバーは、しばらく定期取得から外す', async () => {
			const locked = await createUser('author', 'locked.example');
			await createNoteAgo(locked, 'https://locked.example/notes/locked0001', 2 * HOUR);
			const busy = await createUser('author2', 'busy.example');
			await createNoteAgo(busy, 'https://busy.example/notes/busy000001', 2 * HOUR);

			replies = url => {
				if (url === 'https://locked.example/api/notes/show-partial-bulk') return { status: 401, json: { error: { code: 'CREDENTIAL_REQUIRED' } } };
				if (url === 'https://busy.example/api/notes/show-partial-bulk') return { status: 429, json: null };
				return undefined;
			};

			expect(await service.sweep()).toMatchObject({ due: 2, requests: { bulk: 2, failed: 2 } });
			expect((await service.getSweepHostStates()).map(x => [x.host, x.reason])).toEqual([
				['busy.example', 'rateLimited'],
				['locked.example', 'restricted'],
			]);

			requests = [];
			expect(await service.sweep()).toMatchObject({ due: 0, hostsSkipped: 2 });
			expect(requests).toEqual([]);
		});

		test('24 時間後は、6 時間後に反応が無かった投稿も取る。開いたときに取ってあれば頼まない', async () => {
			const author = await createUser('author', 'late.example');
			const quiet = await createNoteAgo(author, 'https://late.example/notes/late000001', 25 * HOUR);
			const popular = await createNoteAgo(author, 'https://late.example/notes/late000002', 25 * HOUR);
			const opened = await createNoteAgo(author, 'https://late.example/notes/late000003', 2 * HOUR);
			const sixHoursAfter = (note: MiNote) => new Date(idService.parse(note.id).date.getTime() + 6 * HOUR);
			await engagementsRepository.insert([
				// 6 時間後には発信元でも反応が無かった
				{ noteId: quiet.id, route: 'misskey-api', status: 'ok', fetchedAt: sixHoursAfter(quiet), reactionCount: 0, renoteCount: 0, reactions: {}, sweepStage: 2 },
				{ noteId: popular.id, route: 'misskey-api', status: 'ok', fetchedAt: sixHoursAfter(popular), reactionCount: 8, renoteCount: 0, reactions: { '👍': 8 }, sweepStage: 2 },
				// 10 分前に誰かが開いて取ってある
				{ noteId: opened.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(Date.now() - 10 * 60 * 1000), reactionCount: 1, renoteCount: 0, reactions: { '👍': 1 }, sweepStage: 0 },
			]);

			replies = (url, body) => {
				if (url === 'https://late.example/api/notes/show-partial-bulk') {
					expect([...body?.noteIds as string[]].sort()).toEqual(['late000001', 'late000002']);
					return { status: 200, json: [
						{ id: 'late000001', reactions: { '👍': 4 }, reactionEmojis: {} },
						{ id: 'late000002', reactions: { '👍': 9 }, reactionEmojis: {} },
					] };
				}
				return undefined;
			};

			expect(await service.sweep()).toMatchObject({ due: 3, alreadyFresh: 1, checked: 2, found: 2 });
			// リノートの数は前に取れていた分を残す
			expect(await engagementsRepository.findOneByOrFail({ noteId: popular.id })).toMatchObject({ sweepStage: 3, reactionCount: 9, renoteCount: 0 });
			// 6 時間後に 0 件でも、後から付いた分を取る
			expect(await engagementsRepository.findOneByOrFail({ noteId: quiet.id })).toMatchObject({ sweepStage: 3, reactionCount: 4 });
			expect(await engagementsRepository.findOneByOrFail({ noteId: opened.id })).toMatchObject({ sweepStage: 1, reactionCount: 1 });
		});

		test('はなみTL の点は、前に足した分との差だけ足し、1 投稿 100 件まで。減っても引かない（開いたときの取り直しでも足す）', async () => {
			const author = await createUser('author', 'credit.example');
			const note = await createNoteAgo(author, 'https://credit.example/notes/credit0001', 3 * HOUR, { reactions: { '👍': 3 } });
			let count = 20;
			replies = () => ({ status: 200, json: { reactionCount: count, renoteCount: 0, reactions: { '👍': count }, reactionEmojis: {} } });

			// このサーバーに届いている 3 件は引く
			await service.get(note);
			expect((await engagementsRepository.findOneByOrFail({ noteId: note.id })).rankingCredit).toBe(17);

			await engagementsRepository.update({ noteId: note.id }, { fetchedAt: new Date(Date.now() - HOUR) });
			count = 500;
			await service.get(note);
			expect((await engagementsRepository.findOneByOrFail({ noteId: note.id })).rankingCredit).toBe(100);

			await engagementsRepository.update({ noteId: note.id }, { fetchedAt: new Date(Date.now() - HOUR) });
			count = 5;
			await service.get(note);
			expect((await engagementsRepository.findOneByOrFail({ noteId: note.id })).rankingCredit).toBe(100);

			// 100 件 × 重み 0.5（付いた時刻の分だけ少し減る）
			const score = (await app.get(FeaturedService).getHanamiNotesScoresWithCache()).get(note.id);
			expect(score).toBeGreaterThan(48);
			expect(score).toBeLessThanOrEqual(50);
		});

		test('開いたときの取り直しと重なっても、はなみTL の点を二重に足さない', async () => {
			const author = await createUser('author', 'race.example');
			const note = await createNoteAgo(author, 'https://race.example/notes/race000001', 2 * HOUR);

			// 定期取得が答えを待っている間に、誰かが詳細を開いて 40 件分を足し終えた
			const send = vi.mocked(app.get(HttpRequestService).send);
			const original = send.getMockImplementation()!;
			send.mockImplementation(async (url, args) => {
				if (url === 'https://race.example/api/notes/show-partial-bulk') {
					await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(), reactionCount: 40, renoteCount: 0, reactions: { '👍': 40 }, rankingCredit: 40 });
					await app.get(FeaturedService).updateOriginNotesRanking(note.id, 40);
				}
				return original(url, args);
			});
			replies = url => url === 'https://race.example/api/notes/show-partial-bulk'
				? { status: 200, json: [{ id: 'race000001', reactions: { '👍': 40 }, reactionEmojis: {} }] }
				: undefined;

			expect(await service.sweep()).toMatchObject({ found: 1, credited: 0 });
			expect((await engagementsRepository.findOneByOrFail({ noteId: note.id })).rankingCredit).toBe(40);
			// 40 件 × 重み 0.5。二重に足していれば 40 になる
			expect((await app.get(FeaturedService).getHanamiNotesScoresWithCache()).get(note.id)).toBe(20);
		});

		test('直前の取得が失敗していたら、取ってある扱いにせず頼む', async () => {
			const author = await createUser('author', 'retry.example');
			const note = await createNoteAgo(author, 'https://retry.example/notes/retry00001', 2 * HOUR);
			// 1 時間たったあとに開かれたが、取得に失敗していた
			await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'error', statusDetail: 'timeout', fetchedAt: new Date(Date.now() - 10 * 60 * 1000) });
			replies = url => url === 'https://retry.example/api/notes/show-partial-bulk'
				? { status: 200, json: [{ id: 'retry00001', reactions: { '👍': 3 }, reactionEmojis: {} }] }
				: undefined;

			expect(await service.sweep()).toMatchObject({ due: 1, alreadyFresh: 0, checked: 1, found: 1 });
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ status: 'ok', reactionCount: 3, sweepStage: 1 });
		});

		test('答えに数の無い行は、取れていた数を消さずに、答えに無かった扱いにする', async () => {
			const author = await createUser('author', 'partial.example');
			const note = await createNoteAgo(author, 'https://partial.example/notes/partial001', 7 * HOUR);
			const counts = { reactions: { '👍': 12 }, reactionEmojis: {}, renoteCount: 2 };
			await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(idService.parse(note.id).date.getTime() + HOUR), reactionCount: 12, renoteCount: 2, reactions: { '👍': 12 }, sweepStage: 1 });
			await notesRepository.update({ id: note.id }, { originCounts: counts });
			replies = url => url === 'https://partial.example/api/notes/show-partial-bulk' ? { status: 200, json: [{ id: 'partial001' }] } : undefined;

			expect(await service.sweep()).toMatchObject({ checked: 1, found: 0, missing: 1 });
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ status: 'error', reactionCount: 12, renoteCount: 2, sweepStage: 2 });
			expect((await notesRepository.findOneByOrFail({ id: note.id })).originCounts).toEqual(counts);
		});

		test('取りに行っている間に投稿が消されても、同じ塊のほかの投稿は保存する', async () => {
			const author = await createUser('author', 'gone.example');
			const kept = await createNoteAgo(author, 'https://gone.example/notes/gone000001', 2 * HOUR);
			const deleted = await createNoteAgo(author, 'https://gone.example/notes/gone000002', 2 * HOUR);

			const send = vi.mocked(app.get(HttpRequestService).send);
			const original = send.getMockImplementation()!;
			send.mockImplementation(async (url, args) => {
				if (url === 'https://gone.example/api/notes/show-partial-bulk') await notesRepository.delete({ id: deleted.id });
				return original(url, args);
			});
			replies = url => url === 'https://gone.example/api/notes/show-partial-bulk'
				? { status: 200, json: [{ id: 'gone000001', reactions: { '👍': 2 }, reactionEmojis: {} }, { id: 'gone000002', reactions: { '👍': 5 }, reactionEmojis: {} }] }
				: undefined;

			expect(await service.sweep()).toMatchObject({ checked: 1, found: 1, missing: 0 });
			expect(await engagementsRepository.findOneByOrFail({ noteId: kept.id })).toMatchObject({ status: 'ok', reactionCount: 2, sweepStage: 1 });
			expect(await engagementsRepository.findOneBy({ noteId: deleted.id })).toBeNull();
		});

		test('1 件ずつの取得に失敗したら、その段階は次の回にもう 1 度だけ試す', async () => {
			const author = await createUser('author', 'flaky.example');
			const note = await createNoteAgo(author, 'https://flaky.example/notes/flaky00001', 2 * HOUR, { reactions: { '👍': 1 } });
			await redis.hset('noteOriginEngagement:sweepHosts', 'flaky.example', JSON.stringify({ reason: 'noBulk', until: Date.now() + HOUR }));
			replies = url => url === 'https://flaky.example/api/notes/show' ? { status: 500, json: null } : undefined;

			expect(await service.sweep()).toMatchObject({ due: 1, missing: 1, requests: { single: 1, failed: 1 } });
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ status: 'error', sweepStage: 0 });

			// 2 度続けて失敗したら、この段階は諦めて進める
			expect(await service.sweep()).toMatchObject({ due: 1, missing: 1, requests: { single: 1, failed: 1 } });
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ status: 'error', sweepStage: 1 });
			expect(await service.sweep()).toMatchObject({ due: 0 });
		});

		test('ポート付きのサーバーも、信用しないにしてあれば取りに行かない', async () => {
			meta.noteOriginEngagementIgnoredHosts = ['ported.example'];
			const author = await createUser('author', 'ported.example:8443');
			const note = await createNoteAgo(author, 'https://ported.example:8443/notes/ported0001', 2 * HOUR);

			expect((await service.get(note)).state).toBe('ignored');
			expect(await service.sweep()).toMatchObject({ due: 0 });
			expect(requests).toEqual([]);
		});

		test('信用しないサーバーは、開いても定期取得でも取りに行かない', async () => {
			meta.noteOriginEngagementIgnoredHosts = ['untrusted.example'];
			const author = await createUser('author', 'sub.untrusted.example');
			const note = await createNoteAgo(author, 'https://sub.untrusted.example/notes/untrust001', 2 * HOUR);

			expect((await service.get(note, { syncLists: true })).state).toBe('ignored');
			expect(await service.sweep()).toMatchObject({ due: 0 });
			expect(requests).toEqual([]);
		});

		test('定期取得を止めていれば何もしない', async () => {
			meta.enableNoteOriginEngagementSweep = false;
			const author = await createUser('author', 'stopped.example');
			await createNoteAgo(author, 'https://stopped.example/notes/stopped001', 2 * HOUR);

			expect(await service.sweep()).toBeNull();
			expect(requests).toEqual([]);
		});

		test('定期ジョブからは、終わるのを待たずに始める。動いている間は、次の回を重ねて始めない', async () => {
			const author = await createUser('author', 'detached.example');
			const note = await createNoteAgo(author, 'https://detached.example/notes/detached01', 2 * HOUR, { reactions: { '👍': 1 } });

			// 発信元の返事を、こちらが合図するまで止めておく
			let release: () => void = () => {};
			const gate = new Promise<void>(resolve => { release = resolve; });
			replies = async url => {
				if (url !== 'https://detached.example/api/notes/show-partial-bulk') return undefined;
				await gate;
				return { status: 200, json: [{ id: 'detached01', reactions: { '👍': 4 }, reactionEmojis: {} }] };
			};

			// 始めるだけで、すぐ返る（発信元の返事を待たない）
			service.startSweep();
			await vi.waitFor(() => expect(requests.map(x => x.url)).toEqual(['https://detached.example/api/notes/show-partial-bulk']));
			expect(await engagementsRepository.findOneBy({ noteId: note.id })).toBeNull();
			expect(await service.getSweepRuns()).toEqual([]);

			// 動いている間は、重ねて始めない
			expect(await service.sweep()).toBeNull();
			service.startSweep();
			expect(requests).toHaveLength(1);

			release();
			await settle();
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ status: 'ok', reactionCount: 4, sweepStage: 1 });
			expect(await service.getSweepRuns()).toMatchObject([{ due: 1, checked: 1, found: 1 }]);

			// 終われば、次の回は動く
			expect(await service.sweep()).toMatchObject({ due: 0 });
		});

		test('しきい値以上の投稿は、誰が反応したかの一覧も取る（リノートの一覧は、リノートがあると分かっている投稿だけ）', async () => {
			meta.noteOriginEngagementListThreshold = 10;
			// はなみTL の人気の候補に入った投稿は、しきい値未満でも一覧を取る。まずは候補に入らないようにして、しきい値だけを見る
			meta.noteOriginEngagementRankingWeight = 0;
			const author = await createUser('author', 'lists.example');
			const big = await createNoteAgo(author, 'https://lists.example/notes/lists00001', 2 * HOUR);
			const small = await createNoteAgo(author, 'https://lists.example/notes/lists00002', 2 * HOUR);
			// こちらにリノートが 1 件届いている
			const renoted = await createNoteAgo(author, 'https://lists.example/notes/lists00003', 2 * HOUR, { renoteCount: 1 });
			const kay = await createUser('kay', 'lists.example', 'https://lists.example/users/k0');
			directory.set('https://lists.example/users/n0', { username: 'newbie', host: 'lists.example' });

			replies = url => {
				if (url === 'https://lists.example/api/notes/show-partial-bulk') {
					return {
						status: 200, json: [
							{ id: 'lists00001', reactions: { '👍': 12 }, reactionEmojis: {} },
							{ id: 'lists00002', reactions: { '👍': 3 }, reactionEmojis: {} },
							{ id: 'lists00003', reactions: { '👍': 11 }, reactionEmojis: {} },
						],
					};
				}
				if (url === 'https://lists.example/api/notes/reactions') {
					return {
						status: 200, json: [
							{ id: 'lr2', createdAt: '2026-12-16T10:02:00.000Z', type: '👍', user: { id: 'k0', username: 'kay', host: null } },
							{ id: 'lr1', createdAt: '2026-12-16T10:01:00.000Z', type: '👍', user: { id: 'n0', username: 'newbie', host: null } },
						],
					};
				}
				if (url === 'https://lists.example/api/notes/renotes') {
					return { status: 200, json: [{ id: 'lrn0001', createdAt: '2026-12-16T11:00:00.000Z', text: null, user: { id: 'k0', username: 'kay', host: null } }] };
				}
				return undefined;
			};

			const run = await service.sweep();

			expect(run).toMatchObject({
				found: 3,
				lists: { due: 2, synced: 2, failed: 0, rows: 5, truncated: false },
				// newbie は 2 つの投稿の一覧に出てくる。登録は 1 回で、両方の行に結び付く
				people: { attempted: 1, registered: 1, failed: 0, linked: 2, capReached: false },
			});
			// 反応の多い投稿から。3 件の投稿（しきい値未満）には頼まない
			const listRequests = requests.filter(x => !x.url.endsWith('/show-partial-bulk')).map(x => `${x.url.split('/api/')[1]} ${x.body?.noteId as string}`);
			expect([...new Set(listRequests)]).toEqual(['notes/reactions lists00001', 'notes/reactions lists00003', 'notes/renotes lists00003']);
			expect(run!.lists.requests).toBe(listRequests.length);

			const newbie = await usersRepository.findOneByOrFail({ usernameLower: 'newbie', host: 'lists.example' });
			const rowsOf = async (noteId: string) => (await originReactionsRepository.find({ where: { noteId }, order: { id: 'DESC' } })).map(x => [x.username, x.userId]);
			expect(await rowsOf(big.id)).toEqual([['kay', kay.id], ['newbie', newbie.id]]);
			expect(await rowsOf(renoted.id)).toEqual([['kay', kay.id], ['newbie', newbie.id]]);
			expect(await rowsOf(small.id)).toEqual([]);
			expect(await originRenotesRepository.countBy({ noteId: big.id })).toBe(0);
			expect(await originRenotesRepository.countBy({ noteId: renoted.id })).toBe(1);

			expect(await engagementsRepository.findOneByOrFail({ noteId: big.id })).toMatchObject({ listStatus: 'done', listReactionCount: 12, reactionListCursor: 'lr2', renoteListSyncedAt: null });
			expect(await engagementsRepository.findOneByOrFail({ noteId: small.id })).toMatchObject({ listStatus: 'none', listSyncedAt: null });
			// Misskey のまとめ取得はリノートの数を答えないので、一覧で分かった数を表示にも使う
			const renotedRow = await engagementsRepository.findOneByOrFail({ noteId: renoted.id });
			expect(renotedRow).toMatchObject({ listStatus: 'done', renoteCount: 1 });
			expect(renotedRow.renoteListSyncedAt).not.toBeNull();
			expect((await notesRepository.findOneByOrFail({ id: renoted.id })).originCounts?.renoteCount).toBe(1);

			// 発信元の数が増えていなければ、次の回は一覧を頼まない
			requests = [];
			expect(await service.sweep()).toMatchObject({ lists: { due: 0, synced: 0, requests: 0 } });
			expect(requests).toEqual([]);

			// はなみTL の人気の候補に入っていれば、しきい値未満でも取る（発信元にだけある 3 件が、人気の点数に入る）
			meta.noteOriginEngagementRankingWeight = 0.5;
			expect(await service.sweep()).toMatchObject({ lists: { due: 1, synced: 1 } });
			expect(await rowsOf(small.id)).toEqual([['kay', kay.id], ['newbie', newbie.id]]);
		});

		test('一覧を取ったあとに発信元の数が増えたら、増えた分だけを取り足す。sinceId を見ない相手は全部を取り直す', async () => {
			meta.noteOriginEngagementListThreshold = 10;
			const author = await createUser('author', 'topup.example');
			const note = await createNoteAgo(author, 'https://topup.example/notes/topup00001', 7 * HOUR);
			const noteTime = idService.parse(note.id).date.getTime();
			const old = await createUser('old', 'topup.example', 'https://topup.example/users/o0');
			const add1 = await createUser('add1', 'topup.example', 'https://topup.example/users/a1');
			// 1 時間後に、150 件の一覧を取ってある
			await engagementsRepository.insert({
				noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(noteTime + HOUR), reactionCount: 150, renoteCount: null, reactions: { '👍': 150 }, sweepStage: 1,
				listStatus: 'done', listSyncedAt: new Date(noteTime + HOUR), reactionListComplete: true, listReactionCount: 150, reactionListCursor: 'r0150',
			});
			const oldRow = { ...originReactionRow(note.id, 'old', 'topup.example'), userId: old.id, remoteId: 'r0150' };
			await originReactionsRepository.insert(oldRow);

			let originCount = 152;
			let honoursSinceId = true;
			replies = (url, body) => {
				if (url === 'https://topup.example/api/notes/show-partial-bulk') {
					return { status: 200, json: [{ id: 'topup00001', reactions: { '👍': originCount }, reactionEmojis: {} }] };
				}
				if (url === 'https://topup.example/api/notes/reactions') {
					if (body?.sinceId != null && honoursSinceId) {
						expect(body).toEqual({ noteId: 'topup00001', limit: 100, sinceId: 'r0150' });
						// 新しい分だけが、古い順に返る。old は付け直している
						return {
							status: 200, json: [
								{ id: 'r0151', createdAt: '2026-12-16T10:01:00.000Z', type: '👍', user: { id: 'a1', username: 'add1', host: null } },
								{ id: 'r0152', createdAt: '2026-12-16T10:02:00.000Z', type: '❤', user: { id: 'o0', username: 'old', host: null } },
							],
						};
					}
					// sinceId を見ない相手は、いつも新しい順の全部を返す
					return {
						status: 200, json: [
							{ id: 'r0160', createdAt: '2026-12-16T10:10:00.000Z', type: '👍', user: { id: 'a1', username: 'add1', host: null } },
							{ id: 'r0001', createdAt: '2026-12-16T09:00:00.000Z', type: '👍', user: { id: 'o0', username: 'old', host: null } },
						],
					};
				}
				return undefined;
			};

			const run = await service.sweep();

			expect(run).toMatchObject({ found: 1, lists: { due: 1, synced: 1, failed: 0, requests: 1, rows: 1 } });
			const rows = await originReactionsRepository.find({ where: { noteId: note.id }, order: { remoteId: 'ASC' } });
			expect(rows.map(x => [x.username, x.userId, x.reaction, x.remoteId])).toEqual([
				['add1', add1.id, '👍', 'r0151'],
				// 付け直した人は、同じ行のまま新しい方に置き換わる
				['old', old.id, '❤', 'r0152'],
			]);
			expect(rows.find(x => x.username === 'old')!.id).toBe(oldRow.id);
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ listStatus: 'done', listReactionCount: 152, reactionListCursor: 'r0152', reactionListComplete: true });

			// 数がさらに増えたが、この相手は sinceId を見なくなった → 全部を取り直す
			honoursSinceId = false;
			originCount = 160;
			await engagementsRepository.update({ noteId: note.id }, { reactionCount: 160 });
			requests = [];
			expect(await service.sweep()).toMatchObject({ lists: { due: 1, synced: 1, failed: 0 } });
			expect(requests[0].body).toEqual({ noteId: 'topup00001', limit: 100, sinceId: 'r0152' });
			expect(requests[1].body).toEqual({ noteId: 'topup00001', limit: 100 });
			const replaced = await originReactionsRepository.find({ where: { noteId: note.id }, order: { remoteId: 'ASC' } });
			expect(replaced.map(x => [x.username, x.reaction, x.remoteId])).toEqual([['old', '👍', 'r0001'], ['add1', '👍', 'r0160']]);
			expect(await engagementsRepository.findOneByOrFail({ noteId: note.id })).toMatchObject({ listReactionCount: 160, reactionListCursor: 'r0160' });
		});

		test('こちらに反応が届いている投稿を先に頼み、取りそびれて 72 時間を過ぎた投稿も、反応が届いていれば 1 週間以内は拾う', async () => {
			const author = await createUser('author', 'order.example');
			await createNoteAgo(author, 'https://order.example/notes/order00001', 2 * HOUR);
			await createNoteAgo(author, 'https://order.example/notes/order00002', 3 * HOUR, { reactions: { '👍': 1 } });
			const late = await createNoteAgo(author, 'https://order.example/notes/order00003', 80 * HOUR, { reactions: { '👍': 2 } });
			// 72 時間を過ぎていて、こちらに反応も届いていない・1 週間を過ぎている
			const lateQuiet = await createNoteAgo(author, 'https://order.example/notes/order00004', 80 * HOUR);
			const tooOld = await createNoteAgo(author, 'https://order.example/notes/order00005', 8 * 24 * HOUR, { reactions: { '👍': 2 } });

			replies = (url, body) => url === 'https://order.example/api/notes/show-partial-bulk'
				? { status: 200, json: (body?.noteIds as string[]).map(id => ({ id, reactions: { '👍': 4 }, reactionEmojis: {} })) }
				: undefined;

			expect(await service.sweep()).toMatchObject({ due: 3, checked: 3, found: 3 });
			// 段階を交互に（遅い段階から）並べ、同じ段階の中では、こちらに反応が届いている投稿が先
			expect(requests.map(x => x.body)).toEqual([{ noteIds: ['order00003', 'order00002', 'order00001'] }]);
			expect(await engagementsRepository.findOneByOrFail({ noteId: late.id })).toMatchObject({ status: 'ok', reactionCount: 4, sweepStage: 3 });
			expect(await engagementsRepository.findOneBy({ noteId: lateQuiet.id })).toBeNull();
			expect(await engagementsRepository.findOneBy({ noteId: tooOld.id })).toBeNull();

			// 拾い直しは 1 回だけ
			requests = [];
			expect(await service.sweep()).toMatchObject({ due: 0 });
			expect(requests).toEqual([]);
		});

		test('後から登録された人を一覧の行に結び付け、残す日数を過ぎた一覧は消す', async () => {
			const author = await createUser('author', 'keep.example');
			const recent = await createNoteAgo(author, 'https://keep.example/notes/keep000001', 30 * HOUR);
			const expired = await createNoteAgo(author, 'https://keep.example/notes/keep000002', 31 * 24 * HOUR);
			for (const note of [recent, expired]) {
				await engagementsRepository.insert({
					noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(), reactionCount: 1, renoteCount: 0, reactions: { '👍': 1 }, sweepStage: 3,
					listStatus: 'done', listSyncedAt: new Date(), renoteListSyncedAt: new Date(), listReactionCount: 1, reactionListCursor: 'k1',
				});
				await originReactionsRepository.insert(originReactionRow(note.id, 'Late', 'keep.example'));
			}
			// 一覧を取ったあとで、その人が連合で届いて登録された
			const late = await createUser('late', 'keep.example', 'https://keep.example/users/l0');
			meta.noteOriginEngagementDailyNewUsers = 0;

			const run = await service.sweep();

			expect(run).toMatchObject({ people: { linked: 1, attempted: 0 }, expiredLists: 1 });
			expect((await originReactionsRepository.findOneByOrFail({ noteId: recent.id })).userId).toBe(late.id);
			expect(await originReactionsRepository.countBy({ noteId: expired.id })).toBe(0);
			expect(await engagementsRepository.findOneByOrFail({ noteId: expired.id })).toMatchObject({ listStatus: 'none', listSyncedAt: null, renoteListSyncedAt: null, listReactionCount: null, reactionListCursor: null });
			expect(await engagementsRepository.findOneByOrFail({ noteId: recent.id })).toMatchObject({ listStatus: 'done', listReactionCount: 1 });

			// 残す日数が 0 なら消さない
			meta.noteOriginEngagementListRetentionDays = 0;
			await engagementsRepository.update({ noteId: expired.id }, { listStatus: 'done' });
			expect(await service.sweep()).toMatchObject({ expiredLists: 0 });
		});

		test('一覧を残す日数より古い投稿の一覧は、裏で取らない（取っては消すの繰り返しにしない）', async () => {
			const author = await createUser('author', 'short.example');
			// 残す日数は 2 日。1 日前の投稿と 3 日前の投稿（どちらも、しきい値以上の反応がある）
			meta.noteOriginEngagementListRetentionDays = 2;
			meta.noteOriginEngagementListThreshold = 10;
			meta.noteOriginEngagementDailyNewUsers = 0;
			const fresh = await createNoteAgo(author, 'https://short.example/notes/short00001', 26 * HOUR);
			const old = await createNoteAgo(author, 'https://short.example/notes/short00002', 3 * 24 * HOUR);
			for (const note of [fresh, old]) {
				await engagementsRepository.insert({
					noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(), reactionCount: 12, renoteCount: 0, reactions: { '👍': 12 }, sweepStage: 3,
				});
			}
			replies = url => {
				if (url === 'https://short.example/api/notes/reactions') {
					return { status: 200, json: [{ id: 'sr1', createdAt: '2026-12-16T10:00:00.000Z', type: '👍', user: { id: 's0', username: 'sam', host: null } }] };
				}
				return undefined;
			};

			const first = await service.sweep();
			expect(first).toMatchObject({ lists: { due: 1, synced: 1 }, expiredLists: 0 });
			// （発信元の数より少ない答えなので、続きがないかをもう 1 回確かめる。頼む相手の投稿は新しい方だけ）
			expect([...new Set(requests.filter(x => x.url.endsWith('/notes/reactions')).map(x => x.body?.noteId))]).toEqual(['short00001']);
			expect(await originReactionsRepository.countBy({ noteId: old.id })).toBe(0);

			// 次の回も、古い方は頼まない。新しい方は取ったばかりなので頼まない
			requests = [];
			expect(await service.sweep()).toMatchObject({ lists: { due: 0, synced: 0, requests: 0 }, expiredLists: 0 });
			expect(requests.filter(x => !x.url.endsWith('/show-partial-bulk'))).toEqual([]);
		});
	});

	describe('様子の集計（監視用）', () => {
		const HOUR = 1000 * 60 * 60;
		let healthService: NoteOriginEngagementHealthService;

		beforeAll(() => {
			healthService = app.get(NoteOriginEngagementHealthService);
		});

		/** 集計は 30 秒覚えているので、取り直す */
		async function freshHealth() {
			await redis.del('noteOriginEngagement:health');
			return await healthService.get();
		}

		test('機能を止めていれば、そのことだけを知らせる', async () => {
			meta.enableNoteOriginEngagement = false;

			const health = await freshHealth();

			expect(health.severity).toBe('info');
			expect(health.issues).toEqual([{ code: 'disabled', severity: 'info', value: null, threshold: null }]);
			expect(health.settings).toMatchObject({ enabled: false, listThreshold: 0, dailyNewUsers: 1000, listRetentionDays: 30 });
		});

		test('数を取れていない投稿が多い・定期取得が動いていない、を見つけ、取れたら消える', async () => {
			const author = await createUser('author', 'behind.example');
			// こちらに反応が届いている投稿が 50 件。まだ発信元の数を取っていない
			const ids = Array.from({ length: 50 }, (_, i) => idService.gen(Date.now() - 3 * HOUR - i * 1000));
			await notesRepository.insert(ids.map((id, i) => ({
				id, userId: author.id, userHost: author.host, visibility: 'public' as const, text: 'note',
				uri: `https://behind.example/notes/behind${String(i).padStart(4, '0')}`, reactions: { '👍': 1 },
			})));

			const before = await freshHealth();
			expect(before.stats).toEqual({ eligible: 50, fetched: 0, ok: 0, coverage: 0 });
			expect(before.issues).toEqual(expect.arrayContaining([
				{ code: 'statsBehind', severity: 'error', value: 0, threshold: 0.9 },
				{ code: 'sweepNotRunning', severity: 'warn', value: null, threshold: 90 },
				{ code: 'listSweepOff', severity: 'info', value: null, threshold: null },
			]));
			expect(before.severity).toBe('error');
			expect(before.sweep).toMatchObject({ lastFinishedAt: null, minutesSinceLastRun: null, runs24h: 0 });

			replies = (url, body) => url === 'https://behind.example/api/notes/show-partial-bulk'
				? { status: 200, json: (body?.noteIds as string[]).map(id => ({ id, reactions: { '👍': 2 }, reactionEmojis: {} })) }
				: undefined;
			await service.sweep();

			const after = await freshHealth();
			expect(after.stats).toEqual({ eligible: 50, fetched: 50, ok: 50, coverage: 1 });
			expect(after.issues.map(x => x.code)).toEqual(['listSweepOff']);
			expect(after.severity).toBe('info');
			expect(after.sweep).toMatchObject({ minutesSinceLastRun: 0, runs24h: 1, truncatedRuns24h: 0, requests24h: 1, failedRequests24h: 0 });
			expect(after.hourly.length).toBe(24);
			expect(after.hourly[23].originRequests).toBe(1);

			// 続けて呼んでも、30 秒は同じ結果を返す（集計し直さない）
			await engagementsRepository.createQueryBuilder().delete().execute();
			expect((await healthService.get()).stats.fetched).toBe(50);
		});

		test('人気の投稿で、数のわりに一覧に出せる人が少なければ知らせる', async () => {
			meta.noteOriginEngagementListThreshold = 10;
			const author = await createUser('author', 'popular.example');
			const featuredService = app.get(FeaturedService);
			const notes: MiNote[] = [];
			for (let i = 0; i < 5; i++) {
				const note = await createNoteAgo(author, `https://popular.example/notes/popular00${i}`, 3 * HOUR, {
					originCounts: { reactions: { '👍': 40 }, reactionEmojis: {}, renoteCount: 0 },
				});
				await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(), reactionCount: 40, renoteCount: 0, reactions: { '👍': 40 }, sweepStage: 1 });
				await featuredService.updateOriginNotesRanking(note.id, 40);
				notes.push(note);
			}
			// 一覧の行はあるが、人を登録できていない（3 人ぶん）
			await originReactionsRepository.insert(['p1', 'p2', 'p3'].map(name => originReactionRow(notes[0].id, name, 'popular.example')));

			const before = await freshHealth();
			expect(before.popular).toMatchObject({ checked: 5, displayedReactions: 200, listedUsers: 0, ratio: 0, withoutList: 5 });
			expect(before.popular.worst[0]).toMatchObject({ host: 'popular.example', displayed: 40, listed: 0 });
			expect(before.popular.worst.find(x => x.noteId === notes[0].id)).toMatchObject({ unlinked: 3 });
			expect(before.issues).toEqual(expect.arrayContaining([{ code: 'popularListedLow', severity: 'error', value: 0, threshold: 0.5 }]));
			expect(before.people).toMatchObject({ pendingActors: 3, dailyCap: 1000, attempts24h: 0 });
			expect(before.lists).toMatchObject({ threshold: 10, targets: 5, done: 0, waiting: 5, reactionRows: 3, reactionRowsLinked: 0 });

			// 一覧が取れて、人も結び付いた（1 投稿につき 30 人）
			const users = await Promise.all(Array.from({ length: 30 }, (_, i) => createUser(`fan${i}`, 'popular.example')));
			for (const note of notes) {
				await originReactionsRepository.insert(users.map(user => ({ ...originReactionRow(note.id, user.username, 'popular.example'), userId: user.id })));
				await engagementsRepository.update({ noteId: note.id }, { listStatus: 'done', listSyncedAt: new Date(), listReactionCount: 40 });
			}

			const after = await freshHealth();
			expect(after.popular).toMatchObject({ checked: 5, displayedReactions: 200, listedUsers: 150, ratio: 0.75, withoutList: 0 });
			expect(after.issues.some(x => x.code === 'popularListedLow')).toBe(false);
			expect(after.lists).toMatchObject({ targets: 5, done: 5, waiting: 0, reactionRows: 153, reactionRowsLinked: 150 });
		});

		test('知らない人を登録しない・裏で一覧を取らない設定のときは、一覧に出せる人が少なくても、知らせるだけにする', async () => {
			meta.noteOriginEngagementListThreshold = 10;
			const author = await createUser('author', 'popular.example');
			const featuredService = app.get(FeaturedService);
			for (let i = 0; i < 5; i++) {
				const note = await createNoteAgo(author, `https://popular.example/notes/bydesign0${i}`, 3 * HOUR, {
					originCounts: { reactions: { '👍': 40 }, reactionEmojis: {}, renoteCount: 0 },
				});
				await engagementsRepository.insert({ noteId: note.id, route: 'misskey-api', status: 'ok', fetchedAt: new Date(), reactionCount: 40, renoteCount: 0, reactions: { '👍': 40 }, sweepStage: 1 });
				await featuredService.updateOriginNotesRanking(note.id, 40);
			}
			const severityOf = async () => (await freshHealth()).issues.find(x => x.code === 'popularListedLow')?.severity;

			expect(await severityOf()).toBe('error');
			meta.noteOriginEngagementDailyNewUsers = 0;
			expect(await severityOf()).toBe('info');
			meta.noteOriginEngagementDailyNewUsers = 1000;
			meta.noteOriginEngagementListThreshold = 0;
			expect(await severityOf()).toBe('info');
			meta.noteOriginEngagementListThreshold = 10;
			meta.enableNoteOriginEngagementSweep = false;
			expect(await severityOf()).toBe('info');
		});

		test('開いた・乗せたときの取得を見送った回数を返し、多ければ知らせる', async () => {
			await metricsService.add({ listDeclinedBudget: 12, listDeclinedBusy: 3, statsDeclinedBudget: 4 });
			const few = await freshHealth();
			expect(few.onDemand).toEqual({ listDeclinedBudget24h: 12, listDeclinedBusy24h: 3, statsDeclinedBudget24h: 4 });
			expect(few.issues.some(x => x.code === 'onDemandDeclined')).toBe(false);

			await metricsService.add({ listDeclinedBudget: 1 });
			const many = await freshHealth();
			expect(many.issues).toEqual(expect.arrayContaining([{ code: 'onDemandDeclined', severity: 'info', value: 20, threshold: 20 }]));
		});

		test('続けて呼ばれても、集計は 1 本だけ走らせる', async () => {
			await redis.del('noteOriginEngagement:health');
			const compute = vi.spyOn(healthService as unknown as { compute: (...args: unknown[]) => Promise<unknown> }, 'compute');

			const [a, b, c] = await Promise.all([healthService.get(), healthService.get(), healthService.get()]);

			expect(compute).toHaveBeenCalledTimes(1);
			expect(b.generatedAt).toBe(a.generatedAt);
			expect(c.generatedAt).toBe(a.generatedAt);
		});
	});
});
