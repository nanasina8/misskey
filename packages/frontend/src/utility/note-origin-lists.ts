/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { Ref } from 'vue';
import type * as Misskey from 'misskey-js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { $i } from '@/i.js';

type OriginNote = Pick<Misskey.entities.Note, 'id' | 'uri' | 'visibility' | 'localOnly'> & { user: { host: string | null } };

/** カーソルを乗せたときに取りに行く一覧 */
export type OriginListHoverTrigger = 'reactionsHover' | 'renotesHover';

// 同じ投稿の同じ一覧は、しばらく頼み直さない（発信元へ本当に頼むかは、サーバーも決めている）
const REQUEST_INTERVAL = 1000 * 60 * 10;
// 「裏の取得が進んでいる」と言われたら、この時間だけ取得中とみなす。
// - その間に同じ一覧の吹き出しをもう一度出したら、頼み直さずに、中身を読み直す
// - 過ぎたら、次に乗せたときに頼み直す（進んでいたのが別の一覧の取得だと、こちらの一覧はまだ取られていないため。
//   もう取れていれば、サーバーは発信元へ頼まない）
const SYNCING_WINDOW = 1000 * 30;
const MAX_REMEMBERED = 500;
// 裏の取得が終わるのを待って、吹き出しの中身を読み直すまでの時間
const RELOAD_DELAYS = [2000, 5000];

type Requested = {
	/** 次に頼み直してよい時刻 */
	retryAt: number;
	/** この時刻までは、裏の取得が進んでいるとみなす */
	syncingUntil: number;
	/** 応答を待っている依頼（同じ一覧を重ねて頼まない） */
	pending: Promise<boolean> | null;
};

const requested = new Map<string, Requested>();

function forgetOldRequests(now: number): void {
	if (requested.size < MAX_REMEMBERED) return;
	for (const [key, entry] of requested) {
		if (entry.pending == null && now >= entry.retryAt) requested.delete(key);
	}
	// 新しいものばかりで減らなければ、古い順に捨てる
	for (const key of requested.keys()) {
		if (requested.size < MAX_REMEMBERED) break;
		requested.delete(key);
	}
}

/**
 * 発信元サーバーから反応（リアクション・リノート）を取ってこられる投稿か。
 * 他のサーバーの公開・ホームの投稿で、ログインしているときだけ（発信元への通信が出るため）。
 */
export function canFetchOriginEngagement(note: OriginNote): boolean {
	return $i != null
		&& note.user.host != null
		&& note.uri != null
		&& !note.localOnly
		&& (note.visibility === 'public' || note.visibility === 'home');
}

/**
 * 誰がリアクション・リノートしたかの一覧を、発信元から取るよう頼む（カーソルを乗せたとき用）。
 * 裏の取得が進んでいれば true（少し待ってから一覧を読み直すと、発信元の分が入っている）。
 *
 * 同じ投稿の同じ一覧について:
 * - 応答を待っている間・取得が進んでいる間（30 秒）にもう一度呼ばれたら、頼み直さずに true を返す
 *   （同じ投稿の別のリアクションへ移ったときも、後から出た吹き出しの中身を読み直せるように）
 * - 「取りに行かなかった」（取ったばかり・取れない投稿）と言われたら、10 分は頼み直さない
 */
export function requestOriginLists(note: OriginNote, trigger: OriginListHoverTrigger): Promise<boolean> {
	if (!canFetchOriginEngagement(note)) return Promise.resolve(false);

	const key = `${note.id}:${trigger}`;
	const now = Date.now();
	const prev = requested.get(key);
	if (prev != null) {
		if (prev.pending != null) return prev.pending;
		if (now < prev.retryAt) return Promise.resolve(now < prev.syncingUntil);
	}

	forgetOldRequests(now);

	const entry: Requested = { retryAt: now + REQUEST_INTERVAL, syncingUntil: 0, pending: null };
	entry.pending = misskeyApi('notes/origin-engagement/refresh', { noteId: note.id, syncLists: true, trigger }).then(res => {
		entry.pending = null;
		const at = Date.now();
		entry.syncingUntil = res.syncing ? at + SYNCING_WINDOW : 0;
		entry.retryAt = res.syncing ? at + SYNCING_WINDOW : at + REQUEST_INTERVAL;
		return res.syncing;
	}, () => {
		entry.pending = null;
		// 頼めなかったら、次に乗せたときに頼み直す
		if (requested.get(key) === entry) requested.delete(key);
		return false;
	});
	requested.set(key, entry);
	return entry.pending;
}

/**
 * 吹き出し用。カーソルを乗せた一覧の取得を頼み、裏の取得が進んでいれば、吹き出しが出ている間に中身を読み直す。
 */
export function reloadWhenOriginListsArrive(note: OriginNote, trigger: OriginListHoverTrigger, showing: Ref<boolean>, reload: () => Promise<void>): void {
	requestOriginLists(note, trigger).then(async started => {
		if (!started) return;
		for (const delay of RELOAD_DELAYS) {
			await new Promise<void>(resolve => window.setTimeout(resolve, delay));
			if (!showing.value) return;
			await reload().catch(() => {});
		}
	});
}
