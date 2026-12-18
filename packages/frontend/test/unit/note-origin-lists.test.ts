/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ref } from 'vue';
import type * as Misskey from 'misskey-js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { canFetchOriginEngagement, reloadWhenOriginListsArrive, requestOriginLists } from '@/utility/note-origin-lists.js';

vi.mock('@/i.js', () => ({ $i: { id: 'me', username: 'me' } }));
vi.mock('@/utility/misskey-api.js', () => ({ misskeyApi: vi.fn() }));

let seq = 0;

/** 他のサーバーの公開投稿（テストごとに別の投稿にして、頼んだ記憶を持ち越さない） */
function remoteNote(extra: Partial<Misskey.entities.Note> = {}) {
	return {
		id: `note${++seq}`,
		uri: `https://origin.example/notes/${seq}`,
		visibility: 'public',
		localOnly: false,
		user: { host: 'origin.example' },
		...extra,
	} as Misskey.entities.Note;
}

describe('発信元の一覧の取得を頼む', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(misskeyApi).mockReset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('頼めるのは、他のサーバーの公開・ホームの投稿だけ', () => {
		expect(canFetchOriginEngagement(remoteNote())).toBe(true);
		expect(canFetchOriginEngagement(remoteNote({ visibility: 'home' }))).toBe(true);
		expect(canFetchOriginEngagement(remoteNote({ visibility: 'followers' }))).toBe(false);
		expect(canFetchOriginEngagement(remoteNote({ localOnly: true }))).toBe(false);
		expect(canFetchOriginEngagement(remoteNote({ uri: undefined }))).toBe(false);
		expect(canFetchOriginEngagement(remoteNote({ user: { host: null } as Misskey.entities.Note['user'] }))).toBe(false);
	});

	test('このサーバーの投稿では頼まない', async () => {
		expect(await requestOriginLists(remoteNote({ user: { host: null } as Misskey.entities.Note['user'] }), 'reactionsHover')).toBe(false);
		expect(misskeyApi).not.toHaveBeenCalled();
	});

	test('取りに行かなかったと言われた一覧は、10 分は頼み直さない。リアクションとリノートは別に数える', async () => {
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: false } as never);
		const note = remoteNote();

		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledWith('notes/origin-engagement/refresh', { noteId: note.id, syncLists: true, trigger: 'reactionsHover' });
		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledTimes(1);
		expect(await requestOriginLists(note, 'renotesHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(1000 * 60 * 10);
		await requestOriginLists(note, 'reactionsHover');
		expect(misskeyApi).toHaveBeenCalledTimes(3);
	});

	test('裏の取得が進んでいる間は、頼み直さずに「読み直す」と答える。頼み直すのは 30 秒たってから', async () => {
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: true } as never);
		const note = remoteNote();

		// 応答を待っている間に出た 2 つ目の吹き出しは、同じ依頼の答えを使う
		expect(await Promise.all([requestOriginLists(note, 'reactionsHover'), requestOriginLists(note, 'reactionsHover')])).toEqual([true, true]);
		expect(misskeyApi).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(1000 * 29);
		expect(await requestOriginLists(note, 'reactionsHover')).toBe(true);
		expect(misskeyApi).toHaveBeenCalledTimes(1);

		// 30 秒を過ぎたら頼み直す（進んでいたのが別の一覧の取得なら、ここで始まる）。
		// もう取れていれば、サーバーは取りに行かない。そう言われたら、10 分は頼み直さない
		vi.advanceTimersByTime(1000 * 2);
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: false } as never);
		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(1000 * 60);
		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledTimes(2);
	});

	test('頼めなかったら、次に乗せたときに頼み直す', async () => {
		vi.mocked(misskeyApi).mockRejectedValueOnce(new Error('network'));
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: false } as never);
		const note = remoteNote();

		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		// サーバーが取りに行かなかった（取ったばかりなど）ときは false
		expect(await requestOriginLists(note, 'reactionsHover')).toBe(false);
		expect(misskeyApi).toHaveBeenCalledTimes(2);
	});

	test('裏で取り始めたら、吹き出しが出ている間だけ中身を読み直す', async () => {
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: true } as never);
		const showing = ref(true);
		const reload = vi.fn(async () => {});

		reloadWhenOriginListsArrive(remoteNote(), 'reactionsHover', showing, reload);
		await vi.advanceTimersByTimeAsync(1999);
		expect(reload).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(reload).toHaveBeenCalledTimes(1);

		// 吹き出しを閉じたら、もう読み直さない
		showing.value = false;
		await vi.advanceTimersByTimeAsync(10000);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	test('同じ投稿の別のリアクションへ移っても、取得が進んでいる間は、後から出た吹き出しの中身を読み直す', async () => {
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: true } as never);
		const note = remoteNote();
		const reloadA = vi.fn(async () => {});
		const reloadB = vi.fn(async () => {});

		const showingA = ref(true);
		reloadWhenOriginListsArrive(note, 'reactionsHover', showingA, reloadA);
		await vi.advanceTimersByTimeAsync(1000);
		// 1 秒後に、同じ投稿の別のリアクションへ移った
		showingA.value = false;
		reloadWhenOriginListsArrive(note, 'reactionsHover', ref(true), reloadB);
		await vi.advanceTimersByTimeAsync(2000);

		expect(reloadA).not.toHaveBeenCalled();
		expect(reloadB).toHaveBeenCalledTimes(1);
		expect(misskeyApi).toHaveBeenCalledTimes(1);
	});

	test('取りに行かなかったときは読み直さない', async () => {
		vi.mocked(misskeyApi).mockResolvedValue({ syncing: false } as never);
		const reload = vi.fn(async () => {});

		reloadWhenOriginListsArrive(remoteNote(), 'renotesHover', ref(true), reload);
		await vi.advanceTimersByTimeAsync(10000);
		expect(reload).not.toHaveBeenCalled();
	});
});
