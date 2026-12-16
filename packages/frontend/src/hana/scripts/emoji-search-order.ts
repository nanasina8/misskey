/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/** カスタム絵文字の使用状況（名前 → 数） */
export type EmojiUsage = {
	/** 自分が使った回数 */
	mine: ReadonlyMap<string, number>;
	/** サーバー全体で使った人数と回数 */
	server: ReadonlyMap<string, { users: number; count: number; }>;
};

export const emptyEmojiUsage: EmojiUsage = { mine: new Map(), server: new Map() };

/** `:` を外し、空白（全角スペースを含む）を半角スペース 1 個に詰める。文字の形は変えない。 */
function cleanEmojiSearchQuery(query: string): string {
	return query
		.replaceAll(':', '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * 絵文字検索の入力をそろえる。
 * 全角の英数・全角スペース・半角カナを普通の形に直し、`:` を外し、余分な空白を詰める。
 */
export function normalizeEmojiSearchQuery(query: string): string {
	return cleanEmojiSearchQuery(query.normalize('NFKC'));
}

/**
 * 実際に検索に掛ける入力の一覧（重複なし・空は含めない）。
 *
 * 形をそろえた入力だけで探すと、別名が全角の英数や半角カナ・`…`・`？` などで登録されている絵文字が、
 * 同じ字で打っても出なくなる。そのため、打ったままの形と、そろえた形の両方で探す。
 */
export function emojiSearchQueries(query: string): string[] {
	const asTyped = cleanEmojiSearchQuery(query);
	const normalized = normalizeEmojiSearchQuery(query);
	return [...new Set([asTyped, normalized])].filter(x => x !== '');
}

/**
 * 検索結果を、使われている順に並べ替える。
 *
 * 1. 名前が入力と完全に一致するもの
 * 2. 自分が使ったことのあるもの（回数の多い順）
 * 3. サーバー全体で使われているもの（使った人数の多い順、同じなら回数の多い順）
 * 4. 残りは元の順（検索エンジンの返した順）
 */
export function sortEmojisByUsage<T extends { name: string; }>(emojis: readonly T[], query: string, usage: EmojiUsage): T[] {
	const exactName = query.toLowerCase();

	return emojis
		.map((emoji, index) => {
			const server = usage.server.get(emoji.name);
			return {
				emoji,
				index,
				exact: emoji.name.toLowerCase() === exactName,
				mine: usage.mine.get(emoji.name) ?? 0,
				users: server?.users ?? 0,
				count: server?.count ?? 0,
			};
		})
		.sort((a, b) => {
			if (a.exact !== b.exact) return a.exact ? -1 : 1;
			if (a.mine !== b.mine) return b.mine - a.mine;
			if (a.users !== b.users) return b.users - a.users;
			if (a.count !== b.count) return b.count - a.count;
			return a.index - b.index;
		})
		.map(x => x.emoji);
}
