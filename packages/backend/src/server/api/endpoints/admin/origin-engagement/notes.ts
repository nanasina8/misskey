/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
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
				noteId: { type: 'string', optional: false, nullable: false, format: 'id' },
				uri: { type: 'string', optional: false, nullable: true },
				url: { type: 'string', optional: false, nullable: true },
				// 本文の先頭（どの投稿か見分けるため）
				text: { type: 'string', optional: false, nullable: true },
				status: { type: 'string', optional: false, nullable: false, enum: noteOriginEngagementStatuses },
				fetchedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
				originReactionCount: { type: 'number', optional: false, nullable: false },
				federatedReactionCount: { type: 'number', optional: false, nullable: false },
				originRenoteCount: { type: 'number', optional: false, nullable: false },
				federatedRenoteCount: { type: 'number', optional: false, nullable: false },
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
		host: { type: 'string' },
		// recent: 取った時刻の新しい順／gap: 発信元の数がこのサーバーの知っている数より多い順
		sort: { type: 'string', enum: ['recent', 'gap'], default: 'recent' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
		offset: { type: 'integer', minimum: 0, default: 0 },
	},
	required: ['host'],
} as const;

type Row = {
	noteId: string;
	uri: string | null;
	url: string | null;
	text: string | null;
	status: typeof noteOriginEngagementStatuses[number];
	fetchedAt: Date;
	originReactionCount: number;
	federatedReactionCount: number;
	originRenoteCount: number;
	federatedRenoteCount: number;
	listedReactionCount: number;
	thirdPartyReactionCount: number;
	unregisteredCount: number;
};

/**
 * あるサーバーについて、発信元から反応を取った投稿の一覧。数がどれだけ食い違っているかを 1 件ずつ見るためのもの。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.db)
		private db: DataSource,
	) {
		super(meta, paramDef, async (ps) => {
			const order = ps.sort === 'gap'
				? `(x."originReactionCount" - x."federatedReactionCount") + (x."originRenoteCount" - x."federatedRenoteCount") DESC, x."fetchedAt" DESC`
				: 'x."fetchedAt" DESC';

			const rows: Row[] = await this.db.query(`
				SELECT * FROM (
					SELECT e."noteId", n."uri", n."url", LEFT(n."text", 100) AS "text", e."status", e."fetchedAt",
						COALESCE(e."reactionCount", 0)::int AS "originReactionCount",
						(SELECT COALESCE(SUM(v."value"::int), 0) FROM jsonb_each_text(n."reactions") v)::int AS "federatedReactionCount",
						COALESCE(e."renoteCount", 0)::int AS "originRenoteCount",
						n."renoteCount" AS "federatedRenoteCount",
						l."listed"::int AS "listedReactionCount",
						l."thirdParty"::int AS "thirdPartyReactionCount",
						l."unregistered"::int AS "unregisteredCount"
					FROM "note_origin_engagement" e
					INNER JOIN "note" n ON n."id" = e."noteId"
					CROSS JOIN LATERAL (
						SELECT COUNT(*) AS "listed",
							COUNT(*) FILTER (WHERE o."host" <> n."userHost") AS "thirdParty",
							COUNT(*) FILTER (WHERE o."userId" IS NULL) AS "unregistered"
						FROM "note_origin_reaction" o
						WHERE o."noteId" = e."noteId"
					) l
					WHERE n."userHost" = $1
				) x
				ORDER BY ${order}
				LIMIT $2 OFFSET $3
			`, [ps.host.trim().toLowerCase(), ps.limit, ps.offset]);

			return rows.map(row => ({
				...row,
				fetchedAt: row.fetchedAt.toISOString(),
			}));
		});
	}
}
