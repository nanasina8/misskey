/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import type * as Redis from 'ioredis';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { WebfingerService } from '@/core/WebfingerService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { NoteCreateService } from '@/core/NoteCreateService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';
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
	let replies: (url: string, body: Record<string, unknown> | null) => FakeReply | undefined;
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
		// 新しく作った DB の既定値は「連合しない」なので、連合する設定にしておく
		meta.federation = 'all';
		meta.blockedHosts = [];

		vi.spyOn(app.get(HttpRequestService), 'send').mockImplementation(async (url, args) => {
			const body = typeof args?.body === 'string' ? JSON.parse(args.body) as Record<string, unknown> : null;
			requests.push({ url, body, redirect: args?.redirect });
			// Misskey の一覧は、2 ページ目（untilId 付き）を空で返す
			if (body?.untilId != null) return { url, status: 200, json: async () => [], headers: new Headers() } as never;
			const reply = replies(url, body);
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

		await waitListSettled(note.id);

		const row = await engagementsRepository.findOneByOrFail({ noteId: note.id });
		expect(row.listStatus).toBe('done');
		expect(row.reactionListComplete).toBe(true);
		expect(row.renoteListComplete).toBe(true);
		expect(row.unresolvedUserCount).toBe(0);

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

		// すぐもう一度開いても、発信元へは頼まない
		const requestCount = requests.length;
		const second = await service.get(note, { syncLists: true });
		expect(second.list.status).toBe('done');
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

		await waitListSettled(note.id);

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

	test('登録できなかった人は数に入れず、しばらく試し直さない', async () => {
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
		await waitListSettled(note.id);

		// ghost は directory に居ないので登録に失敗する。まだ試していない人ではないので数に入れない
		const row = await engagementsRepository.findOneByOrFail({ noteId: note.id });
		expect(row.listStatus).toBe('done');
		expect(row.unresolvedUserCount).toBe(0);
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(1);
		const reactions = await originReactionsRepository.findBy({ noteId: note.id });
		expect(reactions.map(x => [x.username, x.userId])).toEqual([['ghost', null]]);

		// 一覧が古くなって取り直しても、ghost の登録は試し直さない
		await engagementsRepository.update({ noteId: note.id }, { listSyncedAt: new Date(Date.now() - 1000 * 60 * 60) });
		await service.get(note, { syncLists: true });
		await waitListSettled(note.id);
		expect(vi.mocked(apPersonService.resolvePerson)).toHaveBeenCalledTimes(1);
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
		await waitListSettled(note.id);
		const firstReactions = await originReactionsRepository.find({ where: { noteId: note.id }, order: { id: 'DESC' } });
		const firstRenotes = await originRenotesRepository.find({ where: { noteId: note.id } });
		expect(firstReactions.map(x => x.username)).toEqual(['kai', 'lea']);
		expect(firstRenotes.map(x => x.username)).toEqual(['kai']);

		await engagementsRepository.update({ noteId: note.id }, { listSyncedAt: new Date(Date.now() - 1000 * 60 * 60) });
		await service.get(note, { syncLists: true });
		await waitListSettled(note.id);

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
				return { status: 200, json: { reactionCount: 0, renoteCount: 0, reactions: {}, reactionEmojis: {} } };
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
	});
});
