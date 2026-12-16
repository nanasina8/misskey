/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { TestingModule } from '@nestjs/testing';
import type * as Redis from 'ioredis';
import type { DataSource } from 'typeorm';
import { GlobalModule } from '@/GlobalModule.js';
import { CoreModule } from '@/core/CoreModule.js';
import { IdService } from '@/core/IdService.js';
import {
	CUSTOM_EMOJI_USAGE_FRESH_MS,
	CUSTOM_EMOJI_USAGE_WINDOW_DAYS,
	CustomEmojiUsageService,
} from '@/core/CustomEmojiUsageService.js';
import type {
	EmojisRepository,
	MiUser,
	NoteReactionsRepository,
	NotesRepository,
	UserProfilesRepository,
	UsersRepository,
} from '@/models/_.js';
import { DI } from '@/di-symbols.js';

const DAY = 1000 * 60 * 60 * 24;
const REDIS_KEY = 'customEmojiUsage:server:v1';
const REDIS_LOCK_KEY = 'customEmojiUsage:server:lock';

describe('CustomEmojiUsageService', () => {
	let app: TestingModule;
	let service: CustomEmojiUsageService;
	let idService: IdService;
	let redis: Redis.Redis;
	let db: DataSource;
	let usersRepository: UsersRepository;
	let userProfilesRepository: UserProfilesRepository;
	let notesRepository: NotesRepository;
	let noteReactionsRepository: NoteReactionsRepository;
	let emojisRepository: EmojisRepository;

	let alice: MiUser;
	let bob: MiUser;
	let carol: MiUser;
	let remote: MiUser;

	async function createUser(username: string, host: string | null = null): Promise<MiUser> {
		const user = await usersRepository
			.insert({ id: idService.gen(), username, usernameLower: username.toLowerCase(), host })
			.then(x => usersRepository.findOneByOrFail(x.identifiers[0]));
		await userProfilesRepository.insert({ userId: user.id });
		return user;
	}

	async function createEmoji(name: string, host: string | null = null): Promise<void> {
		await emojisRepository.insert({
			id: idService.gen(),
			updatedAt: new Date(),
			name,
			host,
			category: null,
			originalUrl: `https://example.com/${name}.png`,
			publicUrl: `https://example.com/${name}.png`,
			uri: null,
			type: 'image/png',
			aliases: [],
			license: null,
			localOnly: false,
			isSensitive: false,
			roleIdsThatCanBeUsedThisEmojiAsReaction: [],
		});
	}

	/** 1 人は 1 投稿に 1 回しかリアクションできないので、リアクションごとに投稿を作る */
	async function react(user: MiUser, reaction: string, daysAgo = 0): Promise<void> {
		const noteId = idService.gen();
		await notesRepository.insert({ id: noteId, userId: alice.id, userHost: null, visibility: 'public', text: 'note' });
		await noteReactionsRepository.insert({
			id: idService.gen(Date.now() - daysAgo * DAY),
			userId: user.id,
			noteId,
			reaction,
		});
	}

	beforeAll(async () => {
		app = await Test.createTestingModule({
			imports: [GlobalModule, CoreModule],
		}).compile();

		service = app.get(CustomEmojiUsageService);
		idService = app.get(IdService);
		redis = app.get(DI.redis);
		db = app.get(DI.db);
		usersRepository = app.get(DI.usersRepository);
		userProfilesRepository = app.get(DI.userProfilesRepository);
		notesRepository = app.get(DI.notesRepository);
		noteReactionsRepository = app.get(DI.noteReactionsRepository);
		emojisRepository = app.get(DI.emojisRepository);
	});

	beforeEach(async () => {
		alice = await createUser('alice');
		bob = await createUser('bob');
		carol = await createUser('carol');
		remote = await createUser('remote', 'remote.example');

		await createEmoji('neko');
		await createEmoji('inu');
		await createEmoji('kusa');
		await createEmoji('neko', 'remote.example');
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await noteReactionsRepository.createQueryBuilder().delete().execute();
		await notesRepository.createQueryBuilder().delete().execute();
		await emojisRepository.createQueryBuilder().delete().execute();
		await userProfilesRepository.createQueryBuilder().delete().execute();
		await usersRepository.createQueryBuilder().delete().execute();
		await redis.del(REDIS_KEY, REDIS_LOCK_KEY);
	});

	afterAll(async () => {
		await app.close();
	});

	describe('getServerUsage', () => {
		test('ローカルの利用者がローカルの絵文字を使った人数と回数を、人数の多い順で返す', async () => {
			// neko: 2 人・3 回 / inu: 1 人・4 回 → 回数が少なくても人数の多い neko が先
			await react(alice, ':neko:');
			await react(alice, ':neko:');
			await react(bob, ':neko:');
			await react(carol, ':inu:');
			await react(carol, ':inu:');
			await react(carol, ':inu:');
			await react(carol, ':inu:');

			const usage = await service.getServerUsage();

			expect(usage.emojis).toStrictEqual([
				{ name: 'neko', users: 2, count: 3 },
				{ name: 'inu', users: 1, count: 4 },
			]);
		});

		test('リモートの利用者・リモートの絵文字・標準絵文字・消した絵文字・期間より前の分は数えない', async () => {
			await react(alice, ':kusa:');
			await react(remote, ':kusa:'); // リモートの利用者
			await react(bob, ':neko@remote.example:'); // リモートの絵文字
			await react(bob, '❤'); // 標準絵文字
			await react(bob, ':deleted_emoji:'); // 絵文字の表にもう無い
			await react(carol, ':kusa:', CUSTOM_EMOJI_USAGE_WINDOW_DAYS + 5); // 期間より前

			const usage = await service.getServerUsage();

			expect(usage.emojis).toStrictEqual([
				{ name: 'kusa', users: 1, count: 1 },
			]);
		});

		test('作り置きがあれば数え直さず、そのまま返す', async () => {
			await react(alice, ':neko:');
			const first = await service.getServerUsage();

			await react(bob, ':neko:');
			const second = await service.getServerUsage();

			expect(second).toStrictEqual(first);
			expect(second.emojis).toStrictEqual([{ name: 'neko', users: 1, count: 1 }]);
		});

		test('作り置きが古いときは、古い分を返しつつ裏で作り直す', async () => {
			const stale = {
				aggregatedAt: Date.now() - CUSTOM_EMOJI_USAGE_FRESH_MS - 1000,
				emojis: [{ name: 'inu', users: 9, count: 9 }],
			};
			await redis.set(REDIS_KEY, JSON.stringify(stale));
			await react(alice, ':neko:');

			expect(await service.getServerUsage()).toStrictEqual(stale);

			await expect.poll(async () => {
				const raw = await redis.get(REDIS_KEY);
				return raw == null ? null : JSON.parse(raw).emojis;
			}, { timeout: 10_000 }).toStrictEqual([{ name: 'neko', users: 1, count: 1 }]);
		});

		test('ほかのプロセスが作り直している間は、重ねて作り直さない', async () => {
			const stale = {
				aggregatedAt: Date.now() - CUSTOM_EMOJI_USAGE_FRESH_MS - 1000,
				emojis: [{ name: 'inu', users: 9, count: 9 }],
			};
			await redis.set(REDIS_KEY, JSON.stringify(stale));
			await redis.set(REDIS_LOCK_KEY, '1', 'EX', 60);
			await react(alice, ':neko:');

			expect(await service.getServerUsage()).toStrictEqual(stale);
			await new Promise(resolve => setTimeout(resolve, 300));

			expect(JSON.parse((await redis.get(REDIS_KEY))!)).toStrictEqual(stale);
		});

		test('同時に呼ばれても、数えるのは 1 回だけ', async () => {
			await react(alice, ':neko:');
			// 集計の SQL はトランザクションの中で 1 本だけ流す
			const transaction = vi.spyOn(db, 'transaction');

			const [a, b, c] = await Promise.all([
				service.refreshServerUsage(),
				service.refreshServerUsage(),
				service.refreshServerUsage(),
			]);

			expect(transaction).toHaveBeenCalledTimes(1);
			expect(b).toBe(a);
			expect(c).toBe(a);
			expect(a.emojis).toStrictEqual([{ name: 'neko', users: 1, count: 1 }]);
		});
	});

	describe('getUserUsage', () => {
		test('自分がローカルの絵文字を使った回数を、多い順で返す', async () => {
			await react(alice, ':inu:');
			await react(alice, ':neko:');
			await react(alice, ':neko:');
			await react(alice, '❤');
			await react(alice, ':neko@remote.example:');
			await react(alice, ':kusa:', CUSTOM_EMOJI_USAGE_WINDOW_DAYS + 5);
			await react(alice, ':deleted_emoji:'); // 絵文字の表にもう無い
			await react(bob, ':kusa:');

			expect(await service.getUserUsage(alice.id)).toStrictEqual([
				{ name: 'neko', count: 2 },
				{ name: 'inu', count: 1 },
			]);
		});

		test('使っていなければ空を返す', async () => {
			expect(await service.getUserUsage(carol.id)).toStrictEqual([]);
		});
	});
});
