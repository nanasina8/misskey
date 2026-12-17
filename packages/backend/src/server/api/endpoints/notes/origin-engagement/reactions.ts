/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { MiMeta, NoteOriginEngagementsRepository } from '@/models/_.js';
import type { Config } from '@/config.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { CacheService } from '@/core/CacheService.js';
import { ReactionService } from '@/core/ReactionService.js';
import { IdService } from '@/core/IdService.js';
import { normalizeOriginHost } from '@/misc/note-origin-counts.js';
import { DI } from '@/di-symbols.js';
import { noteEngagementItemRoutes } from '@/models/NoteOriginEngagement.js';
import type { NoteEngagementItemRoute } from '@/models/NoteOriginEngagement.js';

export const meta = {
	tags: ['notes', 'reactions'],

	// 経路や取れ具合は、信用できない情報を見分けるためのもの。一般ユーザーには出さない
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
				id: { type: 'string', optional: false, nullable: false, format: 'id' },
				reaction: { type: 'string', optional: false, nullable: false },
				emojiUrl: { type: 'string', optional: false, nullable: true },
				// どの経路でこのサーバーに来たか（local: このサーバーの人 / federation: 連合で届いた / *-api: 発信元から参考として取った）
				route: { type: 'string', optional: false, nullable: false, enum: noteEngagementItemRoutes },
				// 発信元が答えた日時（連合で届いたものは届いた日時）。分からないものは null
				reactedAt: { type: 'string', optional: false, nullable: true, format: 'date-time' },
				// 発信元から取った日時。連合で届いたものは null
				fetchedAt: { type: 'string', optional: false, nullable: true, format: 'date-time' },
				username: { type: 'string', optional: false, nullable: false },
				// このサーバーの人は null
				host: { type: 'string', optional: false, nullable: true },
				// このサーバーに登録できている場合だけ入る
				user: { type: 'object', optional: false, nullable: true, ref: 'UserLite' },
			},
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: '2edac133-a37d-4477-b38b-8788640b8641',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		reaction: { type: 'string', nullable: true },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
	},
	required: ['noteId'],
} as const;

type Row = {
	id: string;
	userId: string | null;
	username: string;
	host: string | null;
	reaction: string;
	route: NoteEngagementItemRoute;
	reactedAt: Date | null;
	fetchedAt: Date | null;
};

/**
 * 管理者・モデレーター向け。連合で届いた（またはこのサーバーで付いた）リアクションと、発信元から取ったリアクションを、
 * 1 本の一覧にして返す。1 件ずつ、どの経路で来たか（route）を付ける。未登録の人の分も出す。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private serverSettings: MiMeta,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.noteOriginEngagementsRepository)
		private noteOriginEngagementsRepository: NoteOriginEngagementsRepository,

		private getterService: GetterService,
		private noteEntityService: NoteEntityService,
		private userEntityService: UserEntityService,
		private cacheService: CacheService,
		private reactionService: ReactionService,
		private idService: IdService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const note = await this.getterService.getNote(ps.noteId).catch(err => {
				if (err.id === '9725d0ce-ba28-4dde-95a7-2cbb2c15de24') throw new ApiError(meta.errors.noSuchNote);
				throw err;
			});

			if (!await this.noteEntityService.isVisibleForMe(note, me.id)) {
				throw new ApiError(meta.errors.noSuchNote);
			}

			const params: unknown[] = [note.id];
			const param = (value: unknown) => {
				params.push(value);
				return `$${params.length}`;
			};

			let federatedWhere = 'r."noteId" = $1';
			// 機能を止めたら、取ってあった参考の行も見せない。
			// 同じ人のリアクションが連合で届いていれば、そちらが正なので参考の行は出さない（取り直すまでの間の重なりを防ぐ）
			let originWhere = this.serverSettings.enableNoteOriginEngagement ? `o."noteId" = $1 AND NOT EXISTS (
				SELECT 1 FROM "note_reaction" r2
				INNER JOIN "user" u2 ON u2."id" = r2."userId"
				WHERE r2."noteId" = o."noteId"
					AND (r2."userId" = o."userId" OR (u2."host" IS NOT NULL AND u2."usernameLower" || '@' || u2."host" = o."remoteKey"))
			)` : 'FALSE';

			if (ps.reaction != null) {
				// note_reaction はこのサーバーの絵文字を `:name:` で持つ。参考の表は `:name@.:` で持つ
				const databaseReaction = ps.reaction.endsWith('@.:') ? ps.reaction.slice(0, -3) + ':' : ps.reaction;
				federatedWhere += ` AND r."reaction" = ${param(databaseReaction)}`;
				originWhere += ` AND o."reaction" = ${param(ps.reaction)}`;
			}

			// notes/reactions と同じく、自分がミュートしている人は出さない
			const mutedUserIds = await this.cacheService.userMutingsCache.fetch(me.id);
			if (mutedUserIds.size > 0) {
				const muted = param([...mutedUserIds]);
				federatedWhere += ` AND NOT (r."userId" = ANY(${muted}::varchar[]))`;
				originWhere += ` AND (o."userId" IS NULL OR NOT (o."userId" = ANY(${muted}::varchar[])))`;
			}

			let outerWhere = 'TRUE';
			if (ps.untilId != null) outerWhere += ` AND x."id" < ${param(ps.untilId)}`;
			if (ps.sinceId != null) outerWhere += ` AND x."id" > ${param(ps.sinceId)}`;
			// makePaginationQuery と同じく、sinceId だけのときは古い順
			const order = ps.sinceId != null && ps.untilId == null ? 'ASC' : 'DESC';

			const rows: Row[] = await this.db.query(`
				SELECT * FROM (
					SELECT r."id", r."userId", u."username", u."host", r."reaction",
						CASE WHEN u."host" IS NULL THEN 'local' ELSE 'federation' END AS "route",
						NULL::timestamptz AS "reactedAt", NULL::timestamptz AS "fetchedAt"
					FROM "note_reaction" r
					INNER JOIN "user" u ON u."id" = r."userId"
					WHERE ${federatedWhere}
					UNION ALL
					SELECT o."id", o."userId", o."username", o."host", o."reaction", o."route", o."reactedAt", o."fetchedAt"
					FROM "note_origin_reaction" o
					WHERE ${originWhere}
				) x
				WHERE ${outerWhere}
				ORDER BY x."id" ${order}
				LIMIT ${param(ps.limit)}
			`, params);

			const engagement = rows.length > 0 ? await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id }) : null;
			const userIds = [...new Set(rows.map(x => x.userId).filter((x): x is string => x != null))];
			const users = new Map((await this.userEntityService.packMany(userIds, me)).map(x => [x.id, x]));
			const selfHost = normalizeOriginHost(this.config.host);

			return rows.map(row => {
				const isOrigin = row.route === 'misskey-api' || row.route === 'mastodon-api';
				const reaction = isOrigin ? row.reaction : this.reactionService.convertLegacyReaction(row.reaction);
				return {
					id: row.id,
					reaction,
					// 発信元が答えた画像は、発信元から取った行にだけ使う（連合で届いたものの見た目を差し替えさせない）
					emojiUrl: isOrigin ? (engagement?.reactionEmojis[reaction] ?? null) : null,
					route: row.route,
					reactedAt: (isOrigin ? row.reactedAt : this.idService.parse(row.id).date)?.toISOString() ?? null,
					fetchedAt: row.fetchedAt?.toISOString() ?? null,
					username: row.username,
					host: row.host == null || row.host === selfHost ? null : row.host,
					user: (row.userId != null ? users.get(row.userId) : null) ?? null,
				};
			});
		});
	}
}
