/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { domainToASCII } from 'node:url';
import type { NoteOriginCounts } from '@/models/Note.js';

type OriginEngagementSettings = {
	enableNoteOriginEngagement: boolean;
	noteOriginEngagementIgnoredHosts: string[];
};

/**
 * サーバー名をそろえる（小文字、国際化ドメインは xn-- の形、ポートは残す）。
 * UtilityService.toPuny はポート付きだと空文字を返すので、比べるときはこちらを使う。
 */
export function normalizeOriginHost(host: string): string {
	const lower = host.trim().toLowerCase();
	const m = /^(.+?)(:\d{1,5})?$/.exec(lower);
	if (m == null) return lower;
	const ascii = domainToASCII(m[1]);
	return (ascii === '' ? m[1] : ascii) + (m[2] ?? '');
}

/**
 * 発信元から取った反応を信用しないサーバーか（blockedHosts と同じく、サブドメインも含める）。
 * 一覧に example.com とあれば、example.com:8443 のようなポート付きも含める。
 * host は DB に入っている形（投稿者のサーバー名など）を渡す。一覧は保存するときに normalizeOriginHost でそろえてある。
 */
export function isOriginHostIgnored(ignoredHosts: string[], host: string): boolean {
	const lower = host.toLowerCase();
	const full = `.${lower}`;
	const bare = `.${lower.replace(/:\d+$/, '')}`;
	return ignoredHosts.some(x => {
		const suffix = `.${x.toLowerCase()}`;
		return full.endsWith(suffix) || bare.endsWith(suffix);
	});
}

/**
 * 表示に使ってよい発信元の数。機能が止まっている・このサーバーの投稿・信用しないサーバー・まだ取っていない、のときは null。
 */
export function getDisplayableOriginCounts(
	settings: OriginEngagementSettings,
	note: { userHost: string | null; originCounts?: NoteOriginCounts | null },
): NoteOriginCounts | null {
	if (!settings.enableNoteOriginEngagement) return null;
	if (note.userHost == null || note.originCounts == null) return null;
	if (isOriginHostIgnored(settings.noteOriginEngagementIgnoredHosts, note.userHost)) return null;
	return note.originCounts;
}

/**
 * 連合で届いた数と発信元の数を、リアクションごとに大きい方で合わせる。
 * 発信元は自分の投稿への反応をほぼ全部知っているので、普通は発信元の方が多い。
 * 連合で届いているのに発信元の数に入っていない分（取り消しの行き違いなど）は、連合の数を残す。
 */
export function mergeReactionCounts(federated: Record<string, number>, origin: Record<string, number>): Record<string, number> {
	const merged: Record<string, number> = { ...federated };
	for (const [reaction, count] of Object.entries(origin)) {
		if (count > (merged[reaction] ?? 0)) merged[reaction] = count;
	}
	return merged;
}

/**
 * 発信元が教えた絵文字の画像を、投稿の reactionEmojis の形（`name@host`）にする。このサーバーの絵文字は除く。
 */
export function toPackedReactionEmojis(reactionEmojis: Record<string, string>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [reaction, url] of Object.entries(reactionEmojis)) {
		const m = /^:([^:@\s]+)@([^:@\s]+):$/.exec(reaction);
		if (m == null || m[2] === '.') continue;
		result[`${m[1]}@${m[2]}`] = url;
	}
	return result;
}
