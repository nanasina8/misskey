/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { MiMeta } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { sqlLikeEscape } from '@/misc/sql-like-escape.js';
import { isOriginHostIgnored } from '@/misc/note-origin-counts.js';
import { noteOriginEngagementStatuses } from '@/models/NoteOriginEngagement.js';

export const meta = {
	tags: ['admin'],

	requireCredential: true,
	requireModerator: true,
	kind: 'read:admin:origin-engagement',

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			properties: {
				host: { type: 'string', optional: false, nullable: false },
				// 管理者が「信用しない」にしているか（表示に混ぜず、取りにも行かない）
				ignored: { type: 'boolean', optional: false, nullable: false },
				// 発信元に問い合わせた投稿の数と、そのうち数を取れた投稿の数
				noteCount: { type: 'number', optional: false, nullable: false },
				okCount: { type: 'number', optional: false, nullable: false },
				lastFetchedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
				lastStatus: { type: 'string', optional: false, nullable: false, enum: noteOriginEngagementStatuses },
				// 発信元が答えた数の合計と、同じ投稿についてこのサーバーが知っていた数の合計
				originReactionCount: { type: 'number', optional: false, nullable: false },
				federatedReactionCount: { type: 'number', optional: false, nullable: false },
				originRenoteCount: { type: 'number', optional: false, nullable: false },
				federatedRenoteCount: { type: 'number', optional: false, nullable: false },
				// 一覧として取ったリアクションの行の数。そのうち、発信元以外のサーバーの人の分（本当か確かめられない）と、まだ登録できていない人の分
				listedReactionCount: { type: 'number', optional: false, nullable: false },
				thirdPartyReactionCount: { type: 'number', optional: false, nullable: false },
				unregisteredCount: { type: 'number', optional: false, nullable: false },
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		host: { type: 'string', nullable: true },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
		offset: { type: 'integer', minimum: 0, default: 0 },
	},
	required: [],
} as const;

type Row = {
	host: string;
	noteCount: number;
	okCount: number;
	lastFetchedAt: Date;
	lastStatus: typeof noteOriginEngagementStatuses[number];
	originReactionCount: number;
	federatedReactionCount: number;
	originRenoteCount: number;
	federatedRenoteCount: number;
	listedReactionCount: number;
	thirdPartyReactionCount: number;
	unregisteredCount: number;
};

/**
 * 発信元から反応を取ったサーバーごとの集計。発信元の数がこのサーバーの知っている数とかけ離れていないか、
 * 確かめられない他のサーバーの人の分がどれだけあるかを見て、信用しないサーバーを決めるためのもの。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.meta)
		private serverSettings: MiMeta,

		@Inject(DI.db)
		private db: DataSource,
	) {
		super(meta, paramDef, async (ps) => {
			const params: unknown[] = [];
			const param = (value: unknown) => {
				params.push(value);
				return `$${params.length}`;
			};

			let where = 'n."userHost" IS NOT NULL';
			if (ps.host != null && ps.host.trim() !== '') {
				where += ` AND n."userHost" ILIKE ${param(`%${sqlLikeEscape(ps.host.trim().toLowerCase())}%`)}`;
			}

			const rows: Row[] = await this.db.query(`
				WITH "perNote" AS (
					SELECT n."userHost" AS "host", e."status", e."fetchedAt",
						COALESCE(e."reactionCount", 0) AS "originReactions",
						COALESCE(e."renoteCount", 0) AS "originRenotes",
						(SELECT COALESCE(SUM(v."value"::int), 0) FROM jsonb_each_text(n."reactions") v) AS "federatedReactions",
						n."renoteCount" AS "federatedRenotes",
						l."listed", l."thirdParty", l."unregistered"
					FROM "note_origin_engagement" e
					INNER JOIN "note" n ON n."id" = e."noteId"
					CROSS JOIN LATERAL (
						SELECT COUNT(*) AS "listed",
							COUNT(*) FILTER (WHERE o."host" <> n."userHost") AS "thirdParty",
							COUNT(*) FILTER (WHERE o."userId" IS NULL) AS "unregistered"
						FROM "note_origin_reaction" o
						WHERE o."noteId" = e."noteId"
					) l
					WHERE ${where}
				)
				SELECT "host",
					COUNT(*)::int AS "noteCount",
					(COUNT(*) FILTER (WHERE "status" = 'ok'))::int AS "okCount",
					MAX("fetchedAt") AS "lastFetchedAt",
					(array_agg("status" ORDER BY "fetchedAt" DESC))[1] AS "lastStatus",
					SUM("originReactions")::int AS "originReactionCount",
					SUM("federatedReactions")::int AS "federatedReactionCount",
					SUM("originRenotes")::int AS "originRenoteCount",
					SUM("federatedRenotes")::int AS "federatedRenoteCount",
					SUM("listed")::int AS "listedReactionCount",
					SUM("thirdParty")::int AS "thirdPartyReactionCount",
					SUM("unregistered")::int AS "unregisteredCount"
				FROM "perNote"
				GROUP BY "host"
				ORDER BY "noteCount" DESC, "host" ASC
				LIMIT ${param(ps.limit)} OFFSET ${param(ps.offset)}
			`, params);

			return rows.map(row => ({
				...row,
				ignored: isOriginHostIgnored(this.serverSettings.noteOriginEngagementIgnoredHosts, row.host),
				lastFetchedAt: row.lastFetchedAt.toISOString(),
			}));
		});
	}
}
