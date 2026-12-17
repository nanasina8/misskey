/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { Config } from '@/config.js';
import type { MiMeta } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { NoteOriginEngagementQueryService } from '@/core/NoteOriginEngagementQueryService.js';
import { IdService } from '@/core/IdService.js';
import { normalizeOriginHost } from '@/misc/note-origin-counts.js';
import { DI } from '@/di-symbols.js';
import { noteEngagementItemRoutes } from '@/models/NoteOriginEngagement.js';

export const meta = {
	tags: ['notes'],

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
				// どの経路でこのサーバーに来たか（local: このサーバーの人 / federation: 連合で届いた / *-api: 発信元から参考として取った）
				route: { type: 'string', optional: false, nullable: false, enum: noteEngagementItemRoutes },
				isQuote: { type: 'boolean', optional: false, nullable: false },
				// このサーバーにあるリノートなら、その投稿の ID
				noteId: { type: 'string', optional: false, nullable: true, format: 'id' },
				// リノートそのものの URI（分かる場合）
				uri: { type: 'string', optional: false, nullable: true },
				// 発信元が答えた日時（このサーバーにあるものは投稿の日時）。分からないものは null
				renotedAt: { type: 'string', optional: false, nullable: true, format: 'date-time' },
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
			id: '20404ccb-c4f2-4aa2-a3e1-9b51b86d3426',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
		sinceId: { type: 'string', format: 'misskey:id' },
		untilId: { type: 'string', format: 'misskey:id' },
	},
	required: ['noteId'],
} as const;

/**
 * 管理者・モデレーター向け。このサーバーにあるリノート（公開・ホームのみ）と、発信元から取ったリノートを、
 * 1 本の一覧にして返す。1 件ずつ、どの経路で来たか（route）を付ける。未登録の人の分も出す。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private serverSettings: MiMeta,

		private getterService: GetterService,
		private noteEntityService: NoteEntityService,
		private userEntityService: UserEntityService,
		private noteOriginEngagementQueryService: NoteOriginEngagementQueryService,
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

			// 機能を止めたら、取ってあった参考の行も見せない（信用しないサーバーの分は、確かめられるように出す）
			const rows = await this.noteOriginEngagementQueryService.listRenotes(note, me, {
				limit: ps.limit,
				sinceId: ps.sinceId,
				untilId: ps.untilId,
				includeOrigin: this.serverSettings.enableNoteOriginEngagement,
				registeredOnly: false,
			});

			const userIds = [...new Set(rows.map(x => x.userId).filter((x): x is string => x != null))];
			const users = new Map((await this.userEntityService.packMany(userIds, me)).map(x => [x.id, x]));
			const selfHost = normalizeOriginHost(this.config.host);

			return rows.map(row => {
				const isOrigin = row.route === 'misskey-api' || row.route === 'mastodon-api';
				return {
					id: row.id,
					route: row.route,
					isQuote: row.isQuote,
					noteId: isOrigin ? null : row.id,
					uri: row.uri,
					renotedAt: (isOrigin ? row.renotedAt : this.idService.parse(row.id).date)?.toISOString() ?? null,
					fetchedAt: row.fetchedAt?.toISOString() ?? null,
					username: row.username,
					host: row.host == null || row.host === selfHost ? null : row.host,
					user: (row.userId != null ? users.get(row.userId) : null) ?? null,
				};
			});
		});
	}
}
