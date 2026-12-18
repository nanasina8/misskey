/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { NoteOriginEngagementRoute } from '@/models/NoteOriginEngagement.js';
import { emojiRegex } from '@/misc/emoji-regex.js';

/**
 * 発信元サーバーの公開 API の返事を、このサーバーの形に読み替えるだけの関数群。
 * 通信も DB も触らない（相手の返事は信用できない入力として扱い、形が違えば捨てる）。
 */

export type OriginTarget = {
	route: NoteOriginEngagementRoute;
	/** URL に書かれているままのホスト（ポート付きのこともある） */
	host: string;
	/** 発信元での投稿 ID */
	remoteId: string;
};

export type OriginStats = {
	reactionCount: number;
	renoteCount: number;
	reactions: Record<string, number>;
	reactionEmojis: Record<string, string>;
};

export type OriginActor = {
	username: string;
	/** その人のサーバー（小文字） */
	host: string;
	/** ActivityPub の actor の URI（分かる場合） */
	actorUri: string | null;
};

export type OriginReactionItem = OriginActor & {
	remoteId: string | null;
	reaction: string;
	reactedAt: Date | null;
};

export type OriginRenoteItem = OriginActor & {
	remoteUri: string | null;
	isQuote: boolean;
	renotedAt: Date | null;
};

const MAX_REACTION_KINDS = 500;
const MAX_COUNT = 2147483647;
const MAX_URL_LENGTH = 1024;
const USERNAME_PATTERN = /^[\w.-]{1,128}$/;
const HOST_PATTERN = /^[a-z0-9.-]{1,120}(:\d{1,5})?$/;
const CUSTOM_EMOJI_PATTERN = /^:([\w+-]{1,100})(?:@([\w.:-]{1,120}))?:$/;

function isRecord(x: unknown): x is Record<string, unknown> {
	return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function toCount(x: unknown): number | null {
	if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) return null;
	return Math.min(Math.floor(x), MAX_COUNT);
}

function toDate(x: unknown): Date | null {
	if (typeof x !== 'string') return null;
	const t = Date.parse(x);
	if (Number.isNaN(t)) return null;
	// 未来の日時や古すぎる日時は相手の間違いとして捨てる
	if (t > Date.now() + 1000 * 60 * 5 || t < Date.UTC(2000, 0, 1)) return null;
	return new Date(t);
}

function toHttpsUrl(x: unknown): string | null {
	if (typeof x !== 'string' || x.length > MAX_URL_LENGTH) return null;
	try {
		const url = new URL(x);
		return url.protocol === 'https:' ? url.href : null;
	} catch {
		return null;
	}
}

function toHost(x: unknown): string | null {
	if (typeof x !== 'string') return null;
	const host = x.toLowerCase();
	return HOST_PATTERN.test(host) ? host : null;
}

/**
 * 投稿の URI から、発信元での ID と取り方を決める。知らない形なら null。
 */
export function detectOriginTarget(uri: string | null | undefined): OriginTarget | null {
	if (uri == null) return null;
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' || url.search !== '' || url.hash !== '') return null;

	// Misskey とその派生: https://host/notes/<id>
	const misskey = url.pathname.match(/^\/notes\/([a-zA-Z0-9]{8,64})$/);
	if (misskey) return { route: 'misskey-api', host: url.host, remoteId: misskey[1] };

	// Mastodon とその派生: https://host/users/<name>/statuses/<数字の id>
	const mastodon = url.pathname.match(/^\/users\/[^/]+\/statuses\/(\d{1,32})$/);
	if (mastodon) return { route: 'mastodon-api', host: url.host, remoteId: mastodon[1] };

	return null;
}

/**
 * Misskey の API が返すリアクションの書き方を、このサーバーの書き方に直す。
 * - `:name@.:` （発信元自身の絵文字）→ `:name@<発信元>:`
 * - `:name@host:` → そのまま（このサーバーの絵文字なら `:name@.:`）
 * - Unicode 絵文字 → そのまま
 */
export function normalizeMisskeyReaction(type: unknown, originHost: string, selfHost: string): string | null {
	if (typeof type !== 'string' || type.length === 0 || type.length > 200) return null;

	if (type.startsWith(':')) {
		const m = type.match(CUSTOM_EMOJI_PATTERN);
		if (m == null) return null;
		const host = (m[2] == null || m[2] === '.') ? originHost.toLowerCase() : m[2].toLowerCase();
		return host === selfHost.toLowerCase() ? `:${m[1]}@.:` : `:${m[1]}@${host}:`;
	}

	// Unicode 絵文字は 1 つだけのものに限る（このサーバーで付けるときと同じく、異体字セレクタは外す）
	const match = emojiRegex.exec(type);
	if (match == null || match.index !== 0 || match[0].length !== type.length) return null;
	return type.includes('\u200d') ? type : type.replace(/\ufe0f/g, '');
}

function emojiUrlFor(reaction: string, originHost: string, reactionEmojis: Record<string, unknown>): string | null {
	const m = reaction.match(CUSTOM_EMOJI_PATTERN);
	if (m == null || m[2] == null || m[2] === '.') return null; // Unicode、またはこのサーバーの絵文字
	const name = m[1];
	const host = m[2];
	if (host === originHost.toLowerCase()) {
		return `https://${originHost}/emoji/${encodeURIComponent(name)}.webp`;
	}
	// 発信元から見てもリモートの絵文字は、発信元が URL を答えてくれる。無ければ発信元の代理 URL。
	return toHttpsUrl(reactionEmojis[`${name}@${host}`]) ?? `https://${originHost}/emoji/${encodeURIComponent(name)}@${host}.webp`;
}

/**
 * Misskey `notes/show` の返事から数を読む。
 */
export function parseMisskeyNoteStats(body: unknown, originHost: string, selfHost: string): OriginStats | null {
	if (!isRecord(body)) return null;

	const rawReactions = isRecord(body.reactions) ? body.reactions : {};
	const rawEmojis = isRecord(body.reactionEmojis) ? body.reactionEmojis : {};

	const reactions: Record<string, number> = {};
	const reactionEmojis: Record<string, string> = {};
	let sum = 0;

	const entries = Object.entries(rawReactions)
		.map(([type, count]) => [type, toCount(count)] as const)
		.filter((x): x is readonly [string, number] => x[1] != null && x[1] > 0)
		.sort((a, b) => b[1] - a[1]);

	for (const [type, count] of entries) {
		sum = Math.min(sum + count, MAX_COUNT);
		const reaction = normalizeMisskeyReaction(type, originHost, selfHost);
		if (reaction == null) continue;
		if (!(reaction in reactions) && Object.keys(reactions).length >= MAX_REACTION_KINDS) continue;
		reactions[reaction] = Math.min((reactions[reaction] ?? 0) + count, MAX_COUNT);
		const url = emojiUrlFor(reaction, originHost, rawEmojis);
		if (url != null) reactionEmojis[reaction] = url;
	}

	return {
		reactionCount: toCount(body.reactionCount) ?? sum,
		renoteCount: toCount(body.renoteCount) ?? 0,
		reactions,
		reactionEmojis,
	};
}

function parseMisskeyUser(user: unknown, originHost: string): OriginActor | null {
	if (!isRecord(user)) return null;
	if (typeof user.username !== 'string' || !USERNAME_PATTERN.test(user.username)) return null;

	if (user.host == null) {
		// 発信元自身の人。Misskey の actor の URI は /users/<id>
		if (typeof user.id !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(user.id)) return null;
		return {
			username: user.username,
			host: originHost.toLowerCase(),
			actorUri: `https://${originHost}/users/${user.id}`,
		};
	}

	const host = toHost(user.host);
	if (host == null) return null;
	return { username: user.username, host, actorUri: null };
}

/**
 * Misskey `notes/reactions` の 1 ページ分。
 * `lastId` は次のページを頼むときの untilId / sinceId（中身を捨てた行があっても進めるよう、生の最後の ID を返す）。
 * `firstId` は生の最初の ID（新しい順のページなら、いちばん新しいもの）。
 */
export function parseMisskeyReactionPage(body: unknown, originHost: string, selfHost: string): { items: OriginReactionItem[]; rawCount: number; firstId: string | null; lastId: string | null } | null {
	if (!Array.isArray(body)) return null;

	const items: OriginReactionItem[] = [];
	let firstId: string | null = null;
	let lastId: string | null = null;

	for (const row of body) {
		if (!isRecord(row)) continue;
		if (typeof row.id === 'string' && /^[a-zA-Z0-9]{1,64}$/.test(row.id)) {
			firstId ??= row.id;
			lastId = row.id;
		}
		const actor = parseMisskeyUser(row.user, originHost);
		const reaction = normalizeMisskeyReaction(row.type, originHost, selfHost);
		if (actor == null || reaction == null) continue;
		items.push({
			...actor,
			remoteId: typeof row.id === 'string' ? row.id.slice(0, 128) : null,
			reaction,
			reactedAt: toDate(row.createdAt),
		});
	}

	return { items, rawCount: body.length, firstId, lastId };
}

/**
 * Misskey `notes/renotes` の 1 ページ分。
 */
export function parseMisskeyRenotePage(body: unknown, originHost: string): { items: OriginRenoteItem[]; rawCount: number; firstId: string | null; lastId: string | null } | null {
	if (!Array.isArray(body)) return null;

	const items: OriginRenoteItem[] = [];
	let firstId: string | null = null;
	let lastId: string | null = null;

	for (const row of body) {
		if (!isRecord(row)) continue;
		if (typeof row.id !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(row.id)) continue;
		firstId ??= row.id;
		lastId = row.id;
		const actor = parseMisskeyUser(row.user, originHost);
		if (actor == null) continue;

		const isQuote = row.text != null || row.cw != null || row.poll != null || (Array.isArray(row.fileIds) && row.fileIds.length > 0);
		// 別サーバーの人のリノートは uri が付く。発信元自身の人の分は付かないので組み立てる。
		const remoteUri = toHttpsUrl(row.uri) ?? (isQuote
			? `https://${originHost}/notes/${row.id}`
			: `https://${originHost}/notes/${row.id}/activity`);

		items.push({
			...actor,
			remoteUri: remoteUri.length <= 512 ? remoteUri : null,
			isQuote,
			renotedAt: toDate(row.createdAt),
		});
	}

	return { items, rawCount: body.length, firstId, lastId };
}

/**
 * 発信元での ID の新しさを比べる（Misskey 系の ID は、同じ長さなら文字の順が時刻の順）。a の方が新しければ正。
 * 続きだけを取り足すとき、相手が sinceId を見ているかを確かめるのに使う。
 */
export function compareOriginIds(a: string, b: string): number {
	if (a.length !== b.length) return a.length - b.length;
	return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * fedibird・kmyblue 形式の絵文字リアクション 1 つ（name / domain / url）を、このサーバーのリアクションの書き方にする。
 * - カスタム絵文字（画像の URL が付く）: domain が無ければ発信元の絵文字 → `:name@<発信元>:`
 * - Unicode 絵文字（URL が付かない）: そのまま
 */
function mastodonEmojiReactionKey(item: Record<string, unknown>, originHost: string, selfHost: string): string | null {
	if (typeof item.name !== 'string') return null;
	if (item.url == null) return normalizeMisskeyReaction(item.name, originHost, selfHost);
	if (!/^[\w+-]{1,100}$/.test(item.name)) return null;
	const domain = item.domain == null ? toHost(originHost) : toHost(item.domain);
	if (domain == null) return null;
	return domain === selfHost.toLowerCase() ? `:${item.name}@.:` : `:${item.name}@${domain}:`;
}

/**
 * Mastodon `GET /api/v1/statuses/:id` の返事から数を読む。お気に入りは ❤ として数える。
 * fedibird・kmyblue のように絵文字リアクションを答えるサーバーでは、絵文字ごとの数と画像も読む。
 */
export function parseMastodonStatusStats(body: unknown, originHost: string, selfHost: string): OriginStats | null {
	if (!isRecord(body)) return null;
	const favourites = toCount(body.favourites_count);
	const reblogs = toCount(body.reblogs_count);
	if (favourites == null && reblogs == null) return null;

	const reactions: Record<string, number> = {};
	const reactionEmojis: Record<string, string> = {};
	let sum = 0;

	if (favourites != null && favourites > 0) {
		reactions['❤'] = favourites;
		sum = favourites;
	}

	if (Array.isArray(body.emoji_reactions)) {
		for (const item of body.emoji_reactions) {
			if (!isRecord(item)) continue;
			const count = toCount(item.count);
			if (count == null || count === 0) continue;
			const reaction = mastodonEmojiReactionKey(item, originHost, selfHost);
			if (reaction == null) continue;
			if (!(reaction in reactions) && Object.keys(reactions).length >= MAX_REACTION_KINDS) continue;
			reactions[reaction] = Math.min((reactions[reaction] ?? 0) + count, MAX_COUNT);
			sum = Math.min(sum + count, MAX_COUNT);
			const url = toHttpsUrl(item.url);
			if (url != null && reaction.startsWith(':') && !reaction.endsWith('@.:')) reactionEmojis[reaction] = url;
		}
	}

	return {
		reactionCount: sum,
		renoteCount: reblogs ?? 0,
		reactions,
		reactionEmojis,
	};
}

function parseMastodonAccount(row: unknown, originHost: string): OriginActor | null {
	if (!isRecord(row)) return null;
	if (typeof row.username !== 'string' || !USERNAME_PATTERN.test(row.username)) return null;

	const actorUri = toHttpsUrl(row.uri);
	// このサーバーでは「actor の URI のホスト」をその人のサーバーとして持つので、それに合わせる
	let host: string | null = null;
	if (actorUri != null) {
		host = toHost(new URL(actorUri).host);
	} else if (typeof row.acct === 'string' && row.acct.includes('@')) {
		host = toHost(row.acct.split('@')[1]);
	} else {
		host = toHost(originHost);
	}
	if (host == null) return null;

	return { username: row.username, host, actorUri };
}

/**
 * Mastodon `favourited_by` / `reblogged_by` の 1 ページ分（人の一覧）。日時は答えてくれない。
 */
export function parseMastodonAccountPage(body: unknown, originHost: string): { items: OriginActor[]; rawCount: number } | null {
	if (!Array.isArray(body)) return null;

	const items: OriginActor[] = [];
	for (const row of body) {
		const actor = parseMastodonAccount(row, originHost);
		if (actor != null) items.push(actor);
	}

	return { items, rawCount: body.length };
}

/**
 * fedibird `emoji_reactioned_by` の 1 ページ分（誰がどの絵文字を付けたか）。日時は答えてくれない。
 */
export function parseMastodonEmojiReactionPage(body: unknown, originHost: string, selfHost: string): { items: OriginReactionItem[]; rawCount: number } | null {
	if (!Array.isArray(body)) return null;

	const items: OriginReactionItem[] = [];
	for (const row of body) {
		if (!isRecord(row)) continue;
		const actor = parseMastodonAccount(row.account, originHost);
		const reaction = mastodonEmojiReactionKey(row, originHost, selfHost);
		if (actor == null || reaction == null) continue;
		items.push({ ...actor, remoteId: null, reaction, reactedAt: null });
	}

	return { items, rawCount: body.length };
}

/** まとめ取得で取った数。Misskey のまとめ取得はリノートの数を答えないので null */
export type OriginBulkStats = Omit<OriginStats, 'renoteCount'> & { renoteCount: number | null };

/**
 * Misskey `notes/show-partial-bulk` の返事（発信元での投稿 ID ごとのリアクション）を読む。答えに無い投稿は入らない。
 */
export function parseMisskeyBulkStats(body: unknown, originHost: string, selfHost: string): Map<string, OriginBulkStats> | null {
	if (!Array.isArray(body)) return null;

	const result = new Map<string, OriginBulkStats>();
	for (const row of body) {
		if (!isRecord(row) || typeof row.id !== 'string' || !/^[a-zA-Z0-9]{8,64}$/.test(row.id)) continue;
		// reactions の無い行は数が分からない。0 件として保存すると取れていた数を消してしまうので、答えに無かった扱いにする
		if (!isRecord(row.reactions)) continue;
		const stats = parseMisskeyNoteStats({ reactions: row.reactions, reactionEmojis: row.reactionEmojis }, originHost, selfHost);
		if (stats == null) continue;
		result.set(row.id, { ...stats, renoteCount: null });
	}
	return result;
}

/**
 * Mastodon `GET /api/v1/statuses?id[]=` の返事（投稿の配列）を読む。答えに無い投稿は入らない。
 */
export function parseMastodonBulkStats(body: unknown, originHost: string, selfHost: string): Map<string, OriginBulkStats> | null {
	if (!Array.isArray(body)) return null;

	const result = new Map<string, OriginBulkStats>();
	for (const row of body) {
		if (!isRecord(row) || typeof row.id !== 'string' || !/^\d{1,32}$/.test(row.id)) continue;
		const stats = parseMastodonStatusStats(row, originHost, selfHost);
		if (stats != null) result.set(row.id, stats);
	}
	return result;
}

/**
 * Mastodon の Link ヘッダーから次のページの URL を取り出す。別のホストを指していたら使わない。
 */
export function parseNextLink(linkHeader: string | null | undefined, expectedHost: string): string | null {
	if (linkHeader == null) return null;
	for (const part of linkHeader.split(',')) {
		const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/);
		if (m == null) continue;
		const url = toHttpsUrl(m[1]);
		if (url == null) return null;
		return new URL(url).host.toLowerCase() === expectedHost.toLowerCase() ? url : null;
	}
	return null;
}

/** 同じ人を二重に持たないための鍵 */
export function actorKey(actor: { username: string; host: string }): string {
	return `${actor.username.toLowerCase()}@${actor.host.toLowerCase()}`;
}
