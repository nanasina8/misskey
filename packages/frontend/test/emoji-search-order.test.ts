/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { describe, expect, test } from 'vitest';
import { emojiSearchQueries, emptyEmojiUsage, normalizeEmojiSearchQuery, sortEmojisByUsage } from '@/hana/scripts/emoji-search-order.js';
import type { EmojiUsage } from '@/hana/scripts/emoji-search-order.js';

const emojis = (...names: string[]) => names.map(name => ({ name }));
const names = (list: { name: string }[]) => list.map(x => x.name);

function usage(mine: Record<string, number>, server: Record<string, [users: number, count: number]>): EmojiUsage {
	return {
		mine: new Map(Object.entries(mine)),
		server: new Map(Object.entries(server).map(([name, [users, count]]) => [name, { users, count }])),
	};
}

describe('normalizeEmojiSearchQuery', () => {
	test('全角の英数を半角にする', () => {
		expect(normalizeEmojiSearchQuery('ｎｅｋｏ１')).toBe('neko1');
	});

	test('全角スペースを半角スペースにして、AND 検索の区切りとして使えるようにする', () => {
		expect(normalizeEmojiSearchQuery('blobcat　cry')).toBe('blobcat cry');
	});

	test('半角カナを全角カナにする', () => {
		expect(normalizeEmojiSearchQuery('ﾈｺ')).toBe('ネコ');
	});

	test('コロンを外す', () => {
		expect(normalizeEmojiSearchQuery(':blobcat:')).toBe('blobcat');
		expect(normalizeEmojiSearchQuery(':blob')).toBe('blob');
	});

	test('前後と途中の余分な空白を詰める', () => {
		expect(normalizeEmojiSearchQuery('  neko   cry ')).toBe('neko cry');
	});

	test('ひらがな・漢字・大文字小文字はそのまま', () => {
		expect(normalizeEmojiSearchQuery('ねこ')).toBe('ねこ');
		expect(normalizeEmojiSearchQuery('草')).toBe('草');
		expect(normalizeEmojiSearchQuery('Blobcat')).toBe('Blobcat');
	});

	test('コロンや空白だけなら空になる', () => {
		expect(normalizeEmojiSearchQuery(' : ')).toBe('');
	});
});

describe('emojiSearchQueries', () => {
	test('そろえても形が変わらない入力は、1 回だけ探す', () => {
		expect(emojiSearchQueries('neko')).toStrictEqual(['neko']);
		expect(emojiSearchQueries(':neko:')).toStrictEqual(['neko']);
		expect(emojiSearchQueries('ねこ')).toStrictEqual(['ねこ']);
	});

	test('全角の英数・半角カナは、打ったままの形とそろえた形の両方で探す（その字で登録された別名も拾うため）', () => {
		expect(emojiSearchQueries('ｗｗｗ')).toStrictEqual(['ｗｗｗ', 'www']);
		expect(emojiSearchQueries('ｽﾋﾟｷ')).toStrictEqual(['ｽﾋﾟｷ', 'スピキ']);
		expect(emojiSearchQueries('え？')).toStrictEqual(['え？', 'え?']);
	});

	test('全角スペースは、どちらの形でも半角スペース（AND 検索の区切り）にする', () => {
		expect(emojiSearchQueries('blobcat　cry')).toStrictEqual(['blobcat cry']);
		expect(emojiSearchQueries('ｎｅｋｏ　cry')).toStrictEqual(['ｎｅｋｏ cry', 'neko cry']);
	});

	test('コロンや空白だけなら、何も探さない', () => {
		expect(emojiSearchQueries('')).toStrictEqual([]);
		expect(emojiSearchQueries(' :　: ')).toStrictEqual([]);
	});
});

describe('sortEmojisByUsage', () => {
	test('使用状況が無ければ元の順のまま', () => {
		const result = sortEmojisByUsage(emojis('c', 'a', 'b'), 'x', emptyEmojiUsage);
		expect(names(result)).toStrictEqual(['c', 'a', 'b']);
	});

	test('自分がよく使うものが先、その次にサーバー全体で使った人数の多いもの、残りは元の順', () => {
		const result = sortEmojisByUsage(
			emojis('unused1', 'server_few', 'mine_few', 'server_many', 'mine_many', 'unused2'),
			'x',
			usage(
				{ mine_few: 1, mine_many: 20 },
				{ server_few: [2, 50], server_many: [9, 10], mine_few: [1, 1] },
			),
		);
		expect(names(result)).toStrictEqual(['mine_many', 'mine_few', 'server_many', 'server_few', 'unused1', 'unused2']);
	});

	test('サーバー全体は回数より人数を優先し、人数が同じなら回数で比べる', () => {
		const result = sortEmojisByUsage(
			emojis('one_heavy_user', 'many_users', 'many_users_more'),
			'x',
			usage({}, { one_heavy_user: [1, 500], many_users: [5, 5], many_users_more: [5, 8] }),
		);
		expect(names(result)).toStrictEqual(['many_users_more', 'many_users', 'one_heavy_user']);
	});

	test('自分の回数が同じなら、サーバー全体の人数で比べる', () => {
		const result = sortEmojisByUsage(
			emojis('a', 'b'),
			'x',
			usage({ a: 3, b: 3 }, { b: [4, 4] }),
		);
		expect(names(result)).toStrictEqual(['b', 'a']);
	});

	test('名前が入力と完全に一致するものは、使われていなくても先頭', () => {
		const result = sortEmojisByUsage(
			emojis('okaeri', 'OK', 'blobcatok'),
			'ok',
			usage({ okaeri: 99 }, { blobcatok: [50, 50] }),
		);
		expect(names(result)).toStrictEqual(['OK', 'okaeri', 'blobcatok']);
	});

	test('元の配列は書き換えない', () => {
		const input = emojis('a', 'b');
		sortEmojisByUsage(input, 'x', usage({ b: 1 }, {}));
		expect(names(input)).toStrictEqual(['a', 'b']);
	});
});
