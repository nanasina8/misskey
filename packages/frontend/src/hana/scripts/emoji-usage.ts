/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as Misskey from 'misskey-js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { get, set } from '@/utility/idb-proxy.js';
import { $i } from '@/i.js';
import { emptyEmojiUsage } from '@/hana/scripts/emoji-search-order.js';
import type { EmojiUsage } from '@/hana/scripts/emoji-search-order.js';

const STORAGE_KEY = 'emojiUsage';
/** 取り直す間隔 */
const REFRESH_INTERVAL = 1000 * 60 * 60;
/** 取るのに失敗した後、次に試すまでの間隔（検索のたびに投げ直さないため） */
const RETRY_INTERVAL = 1000 * 60 * 5;

type StoredEmojiUsage = {
	userId: string;
	fetchedAt: number;
	res: Misskey.entities.EmojisUsageResponse;
};

let usage: EmojiUsage = emptyEmojiUsage;
/** 最後に取れた時刻 */
let fetchedAt = 0;
/** 最後に取ろうとした時刻（失敗も含む） */
let attemptedAt = 0;
let storageLoaded = false;
let loading: Promise<void> | null = null;

function toUsage(res: Misskey.entities.EmojisUsageResponse): EmojiUsage {
	return {
		mine: new Map(res.mine.map(x => [x.name, x.count])),
		server: new Map(res.server.map(x => [x.name, { users: x.users, count: x.count }])),
	};
}

/** いま手元にある使用状況。まだ取れていなければ空。 */
export function getEmojiUsage(): EmojiUsage {
	return usage;
}

/** 前に取って保存した分があれば、まずそれを使う。読むのは 1 回だけで、壊れていたら無視する。 */
async function loadFromStorage(userId: string): Promise<void> {
	if (storageLoaded) return;
	storageLoaded = true;

	try {
		const stored = await get(STORAGE_KEY) as StoredEmojiUsage | undefined;
		if (stored == null || stored.userId !== userId || typeof stored.fetchedAt !== 'number') return;
		usage = toUsage(stored.res);
		fetchedAt = stored.fetchedAt;
	} catch (err) {
		if (_DEV_) console.warn('[Emoji Usage] failed to read the stored usage', err);
	}
}

async function load(): Promise<void> {
	if ($i == null) return;
	const userId = $i.id;

	await loadFromStorage(userId);

	const now = Date.now();
	if (now - fetchedAt < REFRESH_INTERVAL) return;
	if (now - attemptedAt < RETRY_INTERVAL) return;
	attemptedAt = now;

	const res = await misskeyApi('emojis/usage', {});
	usage = toUsage(res);
	fetchedAt = Date.now();
	await set(STORAGE_KEY, { userId, fetchedAt, res } satisfies StoredEmojiUsage);
}

/**
 * 使用状況が古ければ取り直す。待たずに呼んでよい。
 * 失敗しても検索は元の順で動くので、エラーは出さない（しばらく間をあけてから試し直す）。
 */
export function refreshEmojiUsageIfStale(): Promise<void> {
	loading ??= load()
		.catch(err => {
			if (_DEV_) console.warn('[Emoji Usage] failed to load', err);
		})
		.finally(() => {
			loading = null;
		});
	return loading;
}
