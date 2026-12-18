/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterAll, beforeAll, describe, test, vi } from 'vitest';

process.env.NODE_ENV = 'test';

import * as assert from 'node:assert';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Repository } from 'typeorm';
import type * as misskey from 'misskey-js';
import { genAidx } from '@/misc/id/aidx.js';
import { MiUser } from '@/models/User.js';
import { MiUserProfile } from '@/models/UserProfile.js';
import { MiNote } from '@/models/Note.js';
import { MiNoteReaction } from '@/models/NoteReaction.js';
import { MiBlocking } from '@/models/Blocking.js';
import { MiNoteOriginEngagement } from '@/models/NoteOriginEngagement.js';
import { MiNoteOriginReaction } from '@/models/NoteOriginReaction.js';
import { MiNoteOriginRenote } from '@/models/NoteOriginRenote.js';
import { api, initTestDb, port, post, signup, uploadFile } from '../utils.js';

const HOUR = 1000 * 60 * 60;

describe('他のサーバーの投稿の反応（発信元から取得）', () => {
	let users: Repository<MiUser>;
	let profiles: Repository<MiUserProfile>;
	let notes: Repository<MiNote>;
	let noteReactions: Repository<MiNoteReaction>;
	let engagements: Repository<MiNoteOriginEngagement>;
	let originReactions: Repository<MiNoteOriginReaction>;
	let originRenotes: Repository<MiNoteOriginRenote>;
	let blockings: Repository<MiBlocking>;

	let admin: misskey.entities.SignupResponse;
	let alice: misskey.entities.SignupResponse;
	let remoteNote: MiNote;
	let bob: MiUser;
	let carol: MiUser;
	let erin: MiUser;

	const now = Date.now();

	async function createRemoteUser(username: string, host: string): Promise<MiUser> {
		const id = genAidx(now - 48 * HOUR);
		await users.insert({ id, username, usernameLower: username.toLowerCase(), host, uri: `https://${host}/users/${username}` });
		await profiles.insert({ userId: id });
		return await users.findOneByOrFail({ id });
	}

	beforeAll(async () => {
		const db = await initTestDb(true);
		users = db.getRepository(MiUser);
		profiles = db.getRepository(MiUserProfile);
		notes = db.getRepository(MiNote);
		noteReactions = db.getRepository(MiNoteReaction);
		engagements = db.getRepository(MiNoteOriginEngagement);
		originReactions = db.getRepository(MiNoteOriginReaction);
		originRenotes = db.getRepository(MiNoteOriginRenote);
		blockings = db.getRepository(MiBlocking);

		// このファイルで最初に作った人が管理者になる
		admin = await signup({ username: 'origin_admin' });
		alice = await signup({ username: 'origin_alice' });

		// テストでは、一覧に出てきた知らない人を相手のサーバーへ取りに行かせない（登録の動きは単体テストで確かめる）
		assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementDailyNewUsers: 0 }, admin)).status, 204);
		await vi.waitFor(async () => {
			assert.strictEqual((await api('admin/origin-engagement/status', {}, admin)).body.dailyNewUsers, 0);
		}, { timeout: 5000, interval: 100 });

		const author = await createRemoteUser('author', 'origin.example');
		bob = await createRemoteUser('bob', 'origin.example');
		carol = await createRemoteUser('carol', 'third.example');
		erin = await createRemoteUser('erin', 'origin.example');

		// このサーバーに届いているのはリアクション 2 件（alice と bob）・リノート 2 件（bob と carol のフォロワー限定）。
		// 発信元から取った数は投稿の行にも持つ（一般の人にはこの数を合わせて見せる）
		const noteId = genAidx(now - 10 * HOUR);
		await notes.insert({
			id: noteId, userId: author.id, userHost: author.host, visibility: 'public', text: 'remote', uri: 'https://origin.example/notes/remote0001',
			reactions: { '👍': 2 }, renoteCount: 2,
			originCounts: {
				reactions: { '👍': 2, ':neko@origin.example:': 2, '❤': 1 },
				reactionEmojis: { ':neko@origin.example:': 'https://origin.example/emoji/neko.webp' },
				renoteCount: 3,
			},
		});
		remoteNote = await notes.findOneByOrFail({ id: noteId });

		// 取ってきたばかりにしておく（テストでは発信元へ取りに行かせない）
		await engagements.insert({
			noteId,
			route: 'misskey-api',
			status: 'ok',
			statusDetail: null,
			fetchedAt: new Date(),
			reactionCount: 5,
			renoteCount: 3,
			reactions: { '👍': 2, ':neko@origin.example:': 2, '❤': 1 },
			reactionEmojis: { ':neko@origin.example:': 'https://origin.example/emoji/neko.webp' },
			listStatus: 'done',
			listSyncedAt: new Date(),
			renoteListSyncedAt: new Date(),
			reactionListComplete: true,
			renoteListComplete: true,
			unresolvedUserCount: 1,
		});

		// このサーバーの人（alice）と、連合で届いた人（bob）のリアクション
		await noteReactions.insert({ id: genAidx(now - 1 * HOUR), noteId, userId: alice.id, reaction: '👍' });
		await noteReactions.insert({ id: genAidx(now - 2 * HOUR), noteId, userId: bob.id, reaction: '👍' });
		// 発信元から取った分（carol は登録済み、dan はまだ登録できていない）
		await originReactions.insert({
			id: genAidx(now - 3 * HOUR), noteId, userId: carol.id, username: 'carol', host: 'third.example', remoteKey: 'carol@third.example',
			remoteId: 'r2', reaction: ':neko@origin.example:', route: 'misskey-api', reactedAt: new Date(now - 3 * HOUR), fetchedAt: new Date(),
		});
		await originReactions.insert({
			id: genAidx(now - 4 * HOUR), noteId, userId: null, username: 'dan', host: 'origin.example', remoteKey: 'dan@origin.example',
			remoteId: 'r1', reaction: ':neko@origin.example:', route: 'misskey-api', reactedAt: new Date(now - 4 * HOUR), fetchedAt: new Date(),
		});

		// 連合で届いたリノート（bob）・見せないフォロワー限定のリノート（carol）・発信元から取ったリノート（登録できた erin・まだの dan）
		await notes.insert({ id: genAidx(now - 1 * HOUR), userId: bob.id, userHost: bob.host, visibility: 'public', text: null, renoteId: noteId, uri: 'https://origin.example/notes/rn0001/activity' });
		await notes.insert({ id: genAidx(now - 2 * HOUR), userId: carol.id, userHost: carol.host, visibility: 'followers', text: null, renoteId: noteId, uri: 'https://third.example/notes/rn0002/activity' });
		await originRenotes.insert({
			id: genAidx(now - 5 * HOUR), noteId, userId: null, username: 'dan', host: 'origin.example', remoteKey: 'https://origin.example/notes/rn0003/activity',
			remoteUri: 'https://origin.example/notes/rn0003/activity', isQuote: true, route: 'misskey-api', renotedAt: new Date(now - 5 * HOUR), fetchedAt: new Date(),
		});
		await originRenotes.insert({
			id: genAidx(now - 4 * HOUR), noteId, userId: erin.id, username: 'erin', host: 'origin.example', remoteKey: 'https://origin.example/notes/rn0004/activity',
			remoteUri: 'https://origin.example/notes/rn0004/activity', isQuote: false, route: 'misskey-api', renotedAt: new Date(now - 4 * HOUR), fetchedAt: new Date(),
		});
	}, 1000 * 60 * 2);

	afterAll(async () => {
		await api('admin/update-meta', { noteOriginEngagementDailyNewUsers: 1000 }, admin);
	});

	describe('一般の人には、普通の数・一覧として見える', () => {
		test('投稿の数は、連合で届いた数と発信元の数の大きい方（取得経路などは出さない）', async () => {
			const res = await api('notes/show', { noteId: remoteNote.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(res.body.reactions, { '👍': 2, ':neko@origin.example:': 2, '❤': 1 });
			assert.strictEqual(res.body.reactionCount, 5);
			assert.strictEqual(res.body.renoteCount, 3);
			// このサーバーが知らない絵文字は、発信元が教えた画像を使う
			assert.strictEqual(res.body.reactionEmojis['neko@origin.example'], 'https://origin.example/emoji/neko.webp');
			assert.ok(!('originCounts' in res.body));
		});

		test('取り直しの API も、普通の投稿と同じ形の数だけを返す', async () => {
			const res = await api('notes/origin-engagement/refresh', { noteId: remoteNote.id, syncLists: true }, alice);
			assert.strictEqual(res.status, 200);
			// まだ登録できていない人（dan）がいるので、開いたときに登録の続きを始める。終わるまで resolving が true
			const { resolving, ...counts } = res.body;
			assert.strictEqual(typeof resolving, 'boolean');
			assert.deepStrictEqual(counts, {
				reactions: { '👍': 2, ':neko@origin.example:': 2, '❤': 1 },
				reactionEmojis: { 'neko@origin.example': 'https://origin.example/emoji/neko.webp' },
				reactionLocalEmojis: {},
				reactionCount: 5,
				renoteCount: 3,
				syncing: false,
			});
			await vi.waitFor(async () => {
				const again = await api('notes/origin-engagement/refresh', { noteId: remoteNote.id }, alice);
				assert.strictEqual(again.body.resolving, false);
			}, { timeout: 10000, interval: 100 });
			assert.strictEqual((await api('notes/origin-engagement/refresh', { noteId: remoteNote.id })).status, 401);
		});

		test('カーソルを乗せたときの取り直しは、乗せた一覧だけを頼み、人の登録は始めない', async () => {
			for (const trigger of ['reactionsHover', 'renotesHover'] as const) {
				const res = await api('notes/origin-engagement/refresh', { noteId: remoteNote.id, syncLists: true, trigger }, alice);
				assert.strictEqual(res.status, 200, trigger);
				// 取ったばかりなので、発信元へは頼まない
				assert.strictEqual(res.body.syncing, false, trigger);
				assert.strictEqual(res.body.resolving, false, trigger);
				assert.strictEqual(res.body.reactionCount, 5, trigger);
			}
			assert.strictEqual((await api('notes/origin-engagement/refresh', { noteId: remoteNote.id, syncLists: true, trigger: 'unknown' as never }, alice)).status, 400);
		});

		test('リアクションした人の一覧に、発信元から取った人（このサーバーに登録できた人）も普通に混ざる', async () => {
			const all = await api('notes/reactions', { noteId: remoteNote.id, limit: 10 }, alice);
			assert.strictEqual(all.status, 200);
			assert.deepStrictEqual(all.body.map(x => [x.user.username, x.type]), [
				['origin_alice', '👍'],
				['bob', '👍'],
				['carol', ':neko@origin.example:'],
			]);
			assert.deepStrictEqual(Object.keys(all.body[2]).sort(), ['createdAt', 'id', 'type', 'user']);

			const neko = await api('notes/reactions', { noteId: remoteNote.id, type: ':neko@origin.example:' }, alice);
			assert.deepStrictEqual(neko.body.map(x => x.user.username), ['carol']);
		});

		test('リノートした人の一覧にも、発信元から取った人が普通に混ざる（フォロワー限定・未登録の人は出さない）', async () => {
			const res = await api('notes/origin-engagement/renoters', { noteId: remoteNote.id }, alice);
			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(res.body.map(x => x.user.username), ['bob', 'erin']);
			assert.deepStrictEqual(Object.keys(res.body[1]).sort(), ['id', 'user']);

			// 未ログインでも見られる（notes/renotes と同じ）
			const anonymous = await api('notes/origin-engagement/renoters', { noteId: remoteNote.id });
			assert.deepStrictEqual(anonymous.body.map(x => x.user.username), ['bob', 'erin']);
		});

		test('ミュートしている人は出さない', async () => {
			assert.strictEqual((await api('mute/create', { userId: carol.id }, alice)).status, 204);
			try {
				const res = await api('notes/reactions', { noteId: remoteNote.id }, alice);
				assert.deepStrictEqual(res.body.map(x => x.user.username), ['origin_alice', 'bob']);
			} finally {
				assert.strictEqual((await api('mute/delete', { userId: carol.id }, alice)).status, 204);
			}
		});

		test('取得経路などの内訳と管理画面の API は、一般の人は使えない', async () => {
			const calls = [
				['notes/origin-engagement/show', { noteId: remoteNote.id }],
				['notes/origin-engagement/reactions', { noteId: remoteNote.id }],
				['notes/origin-engagement/renotes', { noteId: remoteNote.id }],
				['admin/origin-engagement/hosts', {}],
				['admin/origin-engagement/notes', { host: 'origin.example' }],
				['admin/origin-engagement/status', {}],
				['admin/origin-engagement/health', {}],
			] as const;
			for (const [endpoint, params] of calls) {
				assert.strictEqual((await api(endpoint, params as never, alice)).status, 403, endpoint);
				assert.strictEqual((await api(endpoint, params as never)).status, 401, endpoint);
			}
		});
	});

	test('内訳: このサーバーの投稿は対象外', async () => {
		const note = await post(alice, { text: 'local' });
		const res = await api('notes/origin-engagement/show', { noteId: note.id }, admin);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.state, 'notApplicable');
	});

	test('内訳: 発信元の数と取得経路を返す', async () => {
		const res = await api('notes/origin-engagement/show', { noteId: remoteNote.id }, admin);
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.body.state, 'ok');
		assert.strictEqual(res.body.route, 'misskey-api');
		assert.strictEqual(res.body.reactionCount, 5);
		assert.strictEqual(res.body.renoteCount, 3);
		assert.deepStrictEqual(res.body.reactions, { '👍': 2, ':neko@origin.example:': 2, '❤': 1 });
		assert.strictEqual(res.body.list.status, 'done');
		assert.strictEqual(res.body.list.unresolvedUserCount, 1);
	});

	test('内訳: リアクションは、このサーバー・連合・発信元から取った分を 1 本にして、経路を付けて新しい順に返す', async () => {
		const res = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, limit: 10 }, admin);
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(res.body.map(x => [x.username, x.host, x.route, x.reaction, x.user?.id ?? null]), [
			['origin_alice', null, 'local', '👍', alice.id],
			['bob', 'origin.example', 'federation', '👍', bob.id],
			['carol', 'third.example', 'misskey-api', ':neko@origin.example:', carol.id],
			['dan', 'origin.example', 'misskey-api', ':neko@origin.example:', null],
		]);
		assert.strictEqual(res.body[2].emojiUrl, 'https://origin.example/emoji/neko.webp');
		assert.strictEqual(res.body[0].fetchedAt, null);
		assert.notStrictEqual(res.body[2].fetchedAt, null);
	});

	test('内訳: リアクションの種類で絞れて、ページもめくれる', async () => {
		const neko = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, reaction: ':neko@origin.example:' }, admin);
		assert.deepStrictEqual(neko.body.map(x => x.username), ['carol', 'dan']);

		const first = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, limit: 2 }, admin);
		const second = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, limit: 2, untilId: first.body[1].id }, admin);
		assert.deepStrictEqual([...first.body, ...second.body].map(x => x.username), ['origin_alice', 'bob', 'carol', 'dan']);
	});

	test('内訳: リノートは、このサーバーにある公開・ホームのものと発信元から取った分を 1 本にする（フォロワー限定は出さない）', async () => {
		const res = await api('notes/origin-engagement/renotes', { noteId: remoteNote.id }, admin);
		assert.strictEqual(res.status, 200);
		assert.deepStrictEqual(res.body.map(x => [x.username, x.route, x.isQuote, x.noteId != null, x.uri]), [
			['bob', 'federation', false, true, 'https://origin.example/notes/rn0001/activity'],
			['erin', 'misskey-api', false, false, 'https://origin.example/notes/rn0004/activity'],
			['dan', 'misskey-api', true, false, 'https://origin.example/notes/rn0003/activity'],
		]);
	});

	test('管理画面: サーバーごとの数と、投稿ごとの一覧を返す', async () => {
		const hosts = await api('admin/origin-engagement/hosts', { host: 'ORIGIN' }, admin);
		assert.strictEqual(hosts.status, 200);
		const row = hosts.body.find(x => x.host === 'origin.example');
		assert.ok(row != null);
		assert.deepStrictEqual({ ...row, lastFetchedAt: typeof row.lastFetchedAt }, {
			host: 'origin.example',
			ignored: false,
			noteCount: 1,
			okCount: 1,
			lastFetchedAt: 'string',
			lastStatus: 'ok',
			originReactionCount: 5,
			federatedReactionCount: 2,
			originRenoteCount: 3,
			federatedRenoteCount: 2,
			listedReactionCount: 2,
			// carol は発信元以外のサーバーの人なので、本当かどうか確かめられない
			thirdPartyReactionCount: 1,
			unregisteredCount: 1,
		});

		const notesRes = await api('admin/origin-engagement/notes', { host: 'origin.example', sort: 'gap' }, admin);
		assert.strictEqual(notesRes.status, 200);
		assert.deepStrictEqual(notesRes.body.map(x => [x.noteId, x.text, x.status, x.originReactionCount, x.federatedReactionCount, x.thirdPartyReactionCount]), [
			[remoteNote.id, 'remote', 'ok', 5, 2, 1],
		]);
	});

	test('管理画面: 定期取得のオン・オフと、はなみTL の人気に使う重み（0〜2）を変えられる', async () => {
		assert.strictEqual((await api('admin/update-meta', { enableNoteOriginEngagementSweep: false, noteOriginEngagementRankingWeight: 0.25 }, admin)).status, 204);
		try {
			const adminMeta = await api('admin/meta', {}, admin);
			assert.strictEqual(adminMeta.body.enableNoteOriginEngagementSweep, false);
			assert.strictEqual(adminMeta.body.noteOriginEngagementRankingWeight, 0.25);
			await vi.waitFor(async () => {
				const status = await api('admin/origin-engagement/status', {}, admin);
				assert.strictEqual(status.status, 200);
				assert.strictEqual(status.body.enabled, true);
				assert.strictEqual(status.body.sweepEnabled, false);
				assert.strictEqual(status.body.rankingWeight, 0.25);
				assert.ok(Array.isArray(status.body.runs) && Array.isArray(status.body.skippedHosts));
			}, { timeout: 5000, interval: 100 });
			assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementRankingWeight: 3 }, admin)).status, 400);
		} finally {
			assert.strictEqual((await api('admin/update-meta', { enableNoteOriginEngagementSweep: true, noteOriginEngagementRankingWeight: 0.5 }, admin)).status, 204);
		}
	});

	test('管理画面: 裏で一覧を取る数・新しく登録する人数の上限・一覧を残す日数を変えられる', async () => {
		const before = (await api('admin/meta', {}, admin)).body;
		assert.strictEqual(before.noteOriginEngagementListThreshold, 10);
		assert.strictEqual(before.noteOriginEngagementDailyNewUsers, 0);
		assert.strictEqual(before.noteOriginEngagementListRetentionDays, 30);

		assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementListThreshold: 20, noteOriginEngagementDailyNewUsers: 300, noteOriginEngagementListRetentionDays: 0 }, admin)).status, 204);
		try {
			const adminMeta = await api('admin/meta', {}, admin);
			assert.strictEqual(adminMeta.body.noteOriginEngagementListThreshold, 20);
			assert.strictEqual(adminMeta.body.noteOriginEngagementDailyNewUsers, 300);
			assert.strictEqual(adminMeta.body.noteOriginEngagementListRetentionDays, 0);
			await vi.waitFor(async () => {
				const status = await api('admin/origin-engagement/status', {}, admin);
				assert.strictEqual(status.body.listThreshold, 20);
				assert.strictEqual(status.body.dailyNewUsers, 300);
				assert.strictEqual(status.body.listRetentionDays, 0);
			}, { timeout: 5000, interval: 100 });
			for (const bad of [{ noteOriginEngagementListThreshold: -1 }, { noteOriginEngagementDailyNewUsers: 1.5 }, { noteOriginEngagementListRetentionDays: 100000 }]) {
				assert.strictEqual((await api('admin/update-meta', bad, admin)).status, 400, JSON.stringify(bad));
			}
		} finally {
			assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementListThreshold: 10, noteOriginEngagementDailyNewUsers: 0, noteOriginEngagementListRetentionDays: 30 }, admin)).status, 204);
			await vi.waitFor(async () => {
				assert.strictEqual((await api('admin/origin-engagement/status', {}, admin)).body.dailyNewUsers, 0);
			}, { timeout: 5000, interval: 100 });
		}
	});

	describe('監視（API だけで様子を確かめる）', () => {
		const script = fileURLToPath(new URL('../../../../scripts/hanami-origin-engagement-monitor.mjs', import.meta.url));

		/** 監視の道具を動かす（トークンは環境変数で渡す） */
		function runMonitor(token: string, args: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> {
			return new Promise(resolve => {
				execFile(process.execPath, [script, '--url', `http://127.0.0.1:${port}`, ...args], { env: { ...process.env, MISSKEY_TOKEN: token }, timeout: 30000 }, (err, stdout, stderr) => {
					resolve({ code: err == null ? 0 : typeof err.code === 'number' ? err.code : -1, stdout, stderr });
				});
			});
		}

		// テスト用のサーバーは「連合しない」が既定。連合を止めていると「機能を止めている」としか返らないので、この間だけ連合する設定にする
		// （新しい人を登録しない設定にしてあり、一覧も取ったばかりなので、ほかのサーバーへは何も頼まない）
		beforeAll(async () => {
			assert.strictEqual((await api('admin/update-meta', { federation: 'all' }, admin)).status, 204);
			await vi.waitFor(async () => {
				assert.strictEqual((await api('admin/origin-engagement/health', {}, admin)).body.settings.federationEnabled, true);
			}, { timeout: 5000, interval: 100 });
		});

		afterAll(async () => {
			assert.strictEqual((await api('admin/update-meta', { federation: 'none' }, admin)).status, 204);
			await vi.waitFor(async () => {
				assert.strictEqual((await api('admin/origin-engagement/health', {}, admin)).body.settings.federationEnabled, false);
			}, { timeout: 5000, interval: 100 });
		});

		test('連合を止めているサーバーでは、機能を止めているとだけ返す', async () => {
			assert.strictEqual((await api('admin/update-meta', { federation: 'none' }, admin)).status, 204);
			try {
				await vi.waitFor(async () => {
					const res = await api('admin/origin-engagement/health', {}, admin);
					assert.deepStrictEqual(res.body.issues, [{ code: 'disabled', severity: 'info', value: null, threshold: null }]);
					assert.strictEqual(res.body.severity, 'info');
				}, { timeout: 5000, interval: 100 });
			} finally {
				assert.strictEqual((await api('admin/update-meta', { federation: 'all' }, admin)).status, 204);
				await vi.waitFor(async () => {
					assert.strictEqual((await api('admin/origin-engagement/health', {}, admin)).body.settings.federationEnabled, true);
				}, { timeout: 5000, interval: 100 });
			}
		});

		test('様子の集計を返す（設定・定期取得・取れている割合・人の登録・見つかった問題）', async () => {
			const res = await api('admin/origin-engagement/health', {}, admin);
			assert.strictEqual(res.status, 200);
			const health = res.body;
			assert.ok(['ok', 'info', 'warn', 'error'].includes(health.severity));
			assert.ok(!Number.isNaN(Date.parse(health.generatedAt)));
			assert.deepStrictEqual(health.settings, {
				enabled: true, sweepEnabled: true, federationEnabled: true,
				listThreshold: 10, dailyNewUsers: 0, listRetentionDays: 30, rankingWeight: 0.5, ignoredHostCount: 0,
			});
			// 新しい人を登録しない設定にしてあることを、お知らせとして挙げる
			assert.deepStrictEqual(health.issues.find(x => x.code === 'registrationOff'), { code: 'registrationOff', severity: 'info', value: null, threshold: null });
			assert.ok(health.issues.every(x => ['info', 'warn', 'error'].includes(x.severity)));
			assert.strictEqual(typeof health.sweep.runs24h, 'number');
			assert.strictEqual(typeof health.stats.eligible, 'number');
			// 一覧に出てきたが、まだ登録できていない人（dan。リアクションとリノートの両方に出るが 1 人と数える）
			assert.ok(health.people.pendingActors >= 1);
			assert.strictEqual(health.people.dailyCap, 0);
			assert.deepStrictEqual(Object.keys(health.people.failures24h).sort(), ['gone', 'invalid', 'noLookup', 'rateLimited', 'refused', 'temporary']);
			// 発信元から取った行と、そのうち人を結び付けられた行（carol の 1 行だけが結び付いている）
			assert.ok(health.lists.reactionRows >= 2);
			assert.ok(health.lists.reactionRowsLinked >= 1 && health.lists.reactionRowsLinked < health.lists.reactionRows);
			assert.strictEqual(health.hourly.length, 24);
			// 開いた・乗せたときの取得を見送った回数（このテストでは見送っていない）
			assert.deepStrictEqual(health.onDemand, { listDeclinedBusy24h: 0, listDeclinedBudget24h: 0, statsDeclinedBudget24h: 0 });
			assert.ok(Array.isArray(health.popular.worst) && Array.isArray(health.people.pausedHosts) && Array.isArray(health.people.failingHosts));
		});

		test('監視の道具は、API だけで様子を読み、重さを終了コードで返す', async () => {
			const health = (await api('admin/origin-engagement/health', {}, admin)).body;
			const expectedCode = health.severity === 'error' ? 2 : health.severity === 'warn' ? 1 : 0;

			const summary = await runMonitor(admin.token);
			assert.strictEqual(summary.code, expectedCode, summary.stderr);
			assert.match(summary.stdout, /^発信元の反応の様子: /);
			assert.match(summary.stdout, /一覧に出てきた知らない人を、登録しない設定です。/);
			assert.match(summary.stdout, /まだ登録できていない人: \d/);
			assert.match(summary.stdout, /開いた・乗せたときの取得を見送った回数（24 時間）: 一覧 0/);
			// トークンは出さない
			assert.ok(!summary.stdout.includes(admin.token) && !summary.stderr.includes(admin.token));

			const json = await runMonitor(admin.token, ['--json']);
			assert.strictEqual(json.code, expectedCode);
			assert.deepStrictEqual(Object.keys(JSON.parse(json.stdout)).sort(), ['generatedAt', 'hourly', 'issues', 'lists', 'onDemand', 'people', 'popular', 'settings', 'severity', 'stats', 'sweep']);
		});

		test('監視の道具は、トークンが違う・権限が無いときは「確かめられなかった」（3）で終わる', async () => {
			const wrong = await runMonitor('wrongtoken0000000');
			assert.strictEqual(wrong.code, 3);
			assert.match(wrong.stderr, /確かめられませんでした/);

			// モデレーターでない人のトークン
			const denied = await runMonitor(alice.token);
			assert.strictEqual(denied.code, 3);
			assert.match(denied.stderr, /権限がありません/);
		});
	});

	test('管理画面: 信用しないサーバーにすると、一般の人の表示から外れ、内訳では「信用しない」になる', async () => {
		assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementIgnoredHosts: [' Origin.Example ', ''] }, admin)).status, 204);
		try {
			const adminMeta = await api('admin/meta', {}, admin);
			assert.deepStrictEqual(adminMeta.body.noteOriginEngagementIgnoredHosts, ['origin.example']);

			// 設定は少し遅れて届く
			await vi.waitFor(async () => {
				// 管理画面はモデレーターも開くので、一覧は admin/meta（管理者だけ）でなく状況 API からも読める
				const status = await api('admin/origin-engagement/status', {}, admin);
				assert.deepStrictEqual(status.body.ignoredHosts, ['origin.example']);
				const shown = await api('notes/show', { noteId: remoteNote.id }, alice);
				assert.deepStrictEqual(shown.body.reactions, { '👍': 2 });
				assert.strictEqual(shown.body.renoteCount, 2);
			}, { timeout: 5000, interval: 100 });
			const reactions = await api('notes/reactions', { noteId: remoteNote.id }, alice);
			assert.deepStrictEqual(reactions.body.map(x => x.user.username), ['origin_alice', 'bob']);
			const renoters = await api('notes/origin-engagement/renoters', { noteId: remoteNote.id }, alice);
			assert.deepStrictEqual(renoters.body.map(x => x.user.username), ['bob']);

			const view = await api('notes/origin-engagement/show', { noteId: remoteNote.id }, admin);
			assert.strictEqual(view.body.state, 'ignored');
			const hosts = await api('admin/origin-engagement/hosts', { host: 'origin' }, admin);
			assert.strictEqual(hosts.body.find(x => x.host === 'origin.example')?.ignored, true);
		} finally {
			assert.strictEqual((await api('admin/update-meta', { noteOriginEngagementIgnoredHosts: [] }, admin)).status, 204);
			await vi.waitFor(async () => {
				const shown = await api('notes/show', { noteId: remoteNote.id }, alice);
				assert.strictEqual(shown.body.reactionCount, 5);
			}, { timeout: 5000, interval: 100 });
		}
	});

	test('管理画面のファイル一覧で、アイコン・バナーに使われているファイルを外せる', async () => {
		const avatar = await uploadFile(alice);
		const other = await uploadFile(alice);
		assert.ok(avatar.body != null && other.body != null);
		assert.strictEqual((await api('i/update', { avatarId: avatar.body.id }, alice)).status, 200);

		const all = await api('admin/drive/files', { userId: alice.id, limit: 100 }, admin);
		assert.strictEqual(all.status, 200);
		assert.ok(all.body.some(x => x.id === avatar.body!.id));

		const excluded = await api('admin/drive/files', { userId: alice.id, limit: 100, excludeUserImages: true }, admin);
		assert.strictEqual(excluded.status, 200);
		assert.ok(!excluded.body.some(x => x.id === avatar.body!.id));
		assert.ok(excluded.body.some(x => x.id === other.body!.id));
	});

	test('無い投稿には NO_SUCH_NOTE を返す', async () => {
		const noteId = genAidx(now);
		const calls = [
			['notes/origin-engagement/show', admin],
			['notes/origin-engagement/reactions', admin],
			['notes/origin-engagement/renotes', admin],
			['notes/origin-engagement/refresh', alice],
			['notes/origin-engagement/renoters', alice],
		] as const;
		for (const [endpoint, user] of calls) {
			const res = await api(endpoint, { noteId }, user);
			assert.strictEqual(res.status, 400, endpoint);
			assert.strictEqual((res.body as unknown as { error: { code: string } }).error.code, 'NO_SUCH_NOTE', endpoint);
		}
	});

	test('sinceId だけを渡すと、古い方から返す', async () => {
		const all = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, limit: 10 }, admin);
		const oldest = all.body[all.body.length - 1];
		const res = await api('notes/origin-engagement/reactions', { noteId: remoteNote.id, sinceId: oldest.id, limit: 2 }, admin);
		assert.deepStrictEqual(res.body.map(x => x.username), [all.body[all.body.length - 2].username, all.body[all.body.length - 3].username]);

		const renoters = await api('notes/origin-engagement/renoters', { noteId: remoteNote.id }, alice);
		const ascending = await api('notes/origin-engagement/renoters', { noteId: remoteNote.id, sinceId: genAidx(now - 48 * HOUR), limit: 1 }, alice);
		assert.deepStrictEqual(ascending.body.map(x => x.user.username), [renoters.body[renoters.body.length - 1].user.username]);
	});

	describe('置き換え・絞り込み・設定', () => {
		let note2: MiNote;
		let eve: misskey.entities.SignupResponse;
		let gina: MiUser;
		let frank: MiUser;
		let hana: MiUser;
		let ivan: MiUser;

		beforeAll(async () => {
			eve = await signup({ username: 'origin_eve' });
			const author = await users.findOneByOrFail({ usernameLower: 'author', host: 'origin.example' });
			gina = await createRemoteUser('gina', 'origin.example');
			frank = await createRemoteUser('frank', 'origin.example');
			hana = await createRemoteUser('hana', 'muted.example');
			ivan = await createRemoteUser('ivan', 'blocked.example');

			const noteId = genAidx(now - 9 * HOUR);
			await notes.insert({
				id: noteId, userId: author.id, userHost: author.host, visibility: 'public', text: 'remote2', uri: 'https://origin.example/notes/remote0002',
				reactions: { ':neko@origin.example:': 1 }, renoteCount: 2,
				originCounts: { reactions: { ':neko@origin.example:': 3 }, reactionEmojis: { ':neko@origin.example:': 'https://origin.example/emoji/neko.webp' }, renoteCount: 4 },
			});
			note2 = await notes.findOneByOrFail({ id: noteId });

			await engagements.insert({
				noteId,
				route: 'misskey-api',
				status: 'ok',
				statusDetail: null,
				fetchedAt: new Date(),
				reactionCount: 3,
				renoteCount: 4,
				reactions: { ':neko@origin.example:': 3 },
				reactionEmojis: { ':neko@origin.example:': 'https://origin.example/emoji/neko.webp' },
				listStatus: 'done',
				listSyncedAt: new Date(),
				reactionListComplete: true,
				renoteListComplete: true,
				unresolvedUserCount: 0,
			});

			// gina は発信元から取ったときは未登録だった。あとから本人のリアクションとリノートが連合で届いた
			await originReactions.insert({
				id: genAidx(now - 3 * HOUR), noteId, userId: null, username: 'gina', host: 'origin.example', remoteKey: 'gina@origin.example',
				remoteId: 'g1', reaction: ':neko@origin.example:', route: 'misskey-api', reactedAt: new Date(now - 3 * HOUR), fetchedAt: new Date(),
			});
			await noteReactions.insert({ id: genAidx(now - 2 * HOUR), noteId, userId: gina.id, reaction: ':neko@origin.example:' });
			await originRenotes.insert({
				id: genAidx(now - 3 * HOUR), noteId, userId: null, username: 'gina', host: 'origin.example', remoteKey: 'acct:gina@origin.example',
				remoteUri: null, isQuote: false, route: 'mastodon-api', renotedAt: null, fetchedAt: new Date(),
			});
			await notes.insert({ id: genAidx(now - 2 * HOUR), userId: gina.id, userHost: gina.host, visibility: 'public', text: null, renoteId: noteId, uri: 'https://origin.example/notes/rn0201/activity' });

			// 発信元から取ったリアクション（まだ誰も登録していない人）
			await originReactions.insert({
				id: genAidx(now - 4 * HOUR), noteId, userId: null, username: 'jun', host: 'origin.example', remoteKey: 'jun@origin.example',
				remoteId: 'j1', reaction: ':neko@origin.example:', route: 'misskey-api', reactedAt: new Date(now - 4 * HOUR), fetchedAt: new Date(),
			});

			// リノート: 連合で届いた frank、発信元から取った hana（ミュートされるサーバー）と ivan（ブロックされるサーバー）
			await notes.insert({ id: genAidx(now - 1 * HOUR), userId: frank.id, userHost: frank.host, visibility: 'public', text: null, renoteId: noteId, uri: 'https://origin.example/notes/rn0202/activity' });
			await originRenotes.insert({
				id: genAidx(now - 5 * HOUR), noteId, userId: hana.id, username: 'hana', host: 'muted.example', remoteKey: 'https://muted.example/notes/rn0203',
				remoteUri: 'https://muted.example/notes/rn0203', isQuote: false, route: 'misskey-api', renotedAt: new Date(now - 5 * HOUR), fetchedAt: new Date(),
			});
			await originRenotes.insert({
				id: genAidx(now - 6 * HOUR), noteId, userId: ivan.id, username: 'ivan', host: 'blocked.example', remoteKey: 'https://blocked.example/notes/rn0204',
				remoteUri: 'https://blocked.example/notes/rn0204', isQuote: false, route: 'misskey-api', renotedAt: new Date(now - 6 * HOUR), fetchedAt: new Date(),
			});
		}, 1000 * 60 * 2);

		afterAll(async () => {
			await api('admin/update-meta', { blockedHosts: [], enableNoteOriginEngagement: true }, admin);
		});

		// 一般の人が見るリノートした人の一覧
		async function renoteNames(user: misskey.entities.SignupResponse): Promise<string[]> {
			const res = await api('notes/origin-engagement/renoters', { noteId: note2.id }, user);
			assert.strictEqual(res.status, 200);
			return res.body.map(x => x.user.username);
		}

		test('連合で届いたら、まだ登録できていなかった人の参考の行は出さない', async () => {
			const reactions = await api('notes/origin-engagement/reactions', { noteId: note2.id }, admin);
			assert.deepStrictEqual(reactions.body.map(x => [x.username, x.route]), [
				['gina', 'federation'],
				['jun', 'misskey-api'],
			]);
			const renotes = await api('notes/origin-engagement/renotes', { noteId: note2.id }, admin);
			assert.deepStrictEqual(renotes.body.map(x => [x.username, x.route]), [
				['frank', 'federation'],
				['gina', 'federation'],
				['hana', 'misskey-api'],
				['ivan', 'misskey-api'],
			]);
		});

		test('発信元が答えた絵文字の画像は、発信元から取った行にだけ付ける', async () => {
			const res = await api('notes/origin-engagement/reactions', { noteId: note2.id }, admin);
			assert.strictEqual(res.body[0].emojiUrl, null);
			assert.strictEqual(res.body[1].emojiUrl, 'https://origin.example/emoji/neko.webp');
		});

		test('凍結された人・自分をブロックしている人のリノートは出さない', async () => {
			await users.update({ id: frank.id }, { isSuspended: true });
			await users.update({ id: hana.id }, { isSuspended: true });
			try {
				assert.deepStrictEqual(await renoteNames(alice), ['gina', 'ivan']);
			} finally {
				await users.update({ id: frank.id }, { isSuspended: false });
				await users.update({ id: hana.id }, { isSuspended: false });
			}

			await blockings.insert({ id: genAidx(now), blockerId: frank.id, blockeeId: eve.id });
			await blockings.insert({ id: genAidx(now), blockerId: ivan.id, blockeeId: eve.id });
			assert.deepStrictEqual(await renoteNames(eve), ['gina', 'hana']);
			assert.deepStrictEqual(await renoteNames(alice), ['frank', 'gina', 'hana', 'ivan']);
			await blockings.delete({ blockeeId: eve.id });
		});

		test('ミュートしたサーバー・ブロックしたサーバーの人のリノートは出さない', async () => {
			assert.strictEqual((await api('i/update', { mutedInstances: ['muted.example'] }, eve)).status, 200);
			assert.deepStrictEqual(await renoteNames(eve), ['frank', 'gina', 'ivan']);
			assert.deepStrictEqual(await renoteNames(alice), ['frank', 'gina', 'hana', 'ivan']);

			assert.strictEqual((await api('admin/update-meta', { blockedHosts: ['blocked.example'] }, admin)).status, 204);
			// 設定は少し遅れて届く
			await vi.waitFor(async () => {
				assert.deepStrictEqual(await renoteNames(alice), ['frank', 'gina', 'hana']);
			}, { timeout: 5000, interval: 100 });
			assert.strictEqual((await api('admin/update-meta', { blockedHosts: [] }, admin)).status, 204);
		});

		test('失敗したときは、詳しい理由も内訳に出す（モデレーターだけが見る）', async () => {
			await engagements.update({ noteId: note2.id }, { status: 'error', statusDetail: 'Blocked address: 10.0.0.1', fetchedAt: new Date() });
			try {
				const moderator = await api('notes/origin-engagement/show', { noteId: note2.id }, admin);
				assert.strictEqual(moderator.body.state, 'error');
				assert.strictEqual(moderator.body.detail, 'Blocked address: 10.0.0.1');
			} finally {
				await engagements.update({ noteId: note2.id }, { status: 'ok', statusDetail: null, fetchedAt: new Date() });
			}
		});

		test('管理画面で止めると、数も参考の行も返さない', async () => {
			assert.strictEqual((await api('admin/update-meta', { enableNoteOriginEngagement: false }, admin)).status, 204);
			const adminMeta = await api('admin/meta', {}, admin);
			assert.strictEqual(adminMeta.body.enableNoteOriginEngagement, false);

			await vi.waitFor(async () => {
				const res = await api('notes/origin-engagement/show', { noteId: note2.id }, admin);
				assert.strictEqual(res.body.state, 'disabled');
			}, { timeout: 5000, interval: 100 });
			const reactions = await api('notes/origin-engagement/reactions', { noteId: note2.id }, admin);
			assert.deepStrictEqual(reactions.body.map(x => x.route), ['federation']);
			const renotes = await api('notes/origin-engagement/renotes', { noteId: note2.id }, admin);
			assert.deepStrictEqual(renotes.body.map(x => x.route), ['federation', 'federation']);

			// 一般の人の表示も、このサーバーに届いた分だけに戻る
			const shown = await api('notes/show', { noteId: note2.id }, alice);
			assert.deepStrictEqual(shown.body.reactions, { ':neko@origin.example:': 1 });
			assert.strictEqual(shown.body.renoteCount, 2);
			assert.deepStrictEqual(await renoteNames(alice), ['frank', 'gina']);

			assert.strictEqual((await api('admin/update-meta', { enableNoteOriginEngagement: true }, admin)).status, 204);
			await vi.waitFor(async () => {
				const res = await api('notes/origin-engagement/show', { noteId: note2.id }, admin);
				assert.strictEqual(res.body.state, 'ok');
			}, { timeout: 5000, interval: 100 });
			const restored = await api('notes/show', { noteId: note2.id }, alice);
			assert.deepStrictEqual(restored.body.reactions, { ':neko@origin.example:': 3 });
			assert.strictEqual(restored.body.renoteCount, 4);
		});
	});
});
