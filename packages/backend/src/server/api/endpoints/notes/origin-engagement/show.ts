/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';
import { noteOriginEngagementListStatuses, noteOriginEngagementRoutes, noteOriginEngagementStatuses } from '@/models/NoteOriginEngagement.js';

export const meta = {
	tags: ['notes'],

	// 経路・状態・失敗の理由は、信用できない情報を見分けるためのもの。一般ユーザーには出さない
	requireCredential: true,
	requireModerator: true,
	kind: 'read:admin:origin-engagement',

	limit: {
		duration: 1000 * 60 * 60,
		max: 600,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			state: {
				type: 'string',
				optional: false, nullable: false,
				enum: ['disabled', 'notApplicable', 'ignored', ...noteOriginEngagementStatuses],
			},
			// 失敗の詳しい理由（内部のエラー文を含む）
			detail: { type: 'string', optional: false, nullable: true },
			route: {
				type: 'string',
				optional: false, nullable: true,
				enum: [...noteOriginEngagementRoutes, null],
			},
			fetchedAt: { type: 'string', optional: false, nullable: true, format: 'date-time' },
			reactionCount: { type: 'integer', optional: false, nullable: true },
			renoteCount: { type: 'integer', optional: false, nullable: true },
			reactions: {
				type: 'object',
				optional: false, nullable: false,
				additionalProperties: {
					anyOf: [{ type: 'number' }],
				},
			},
			reactionEmojis: {
				type: 'object',
				optional: false, nullable: false,
				additionalProperties: {
					anyOf: [{ type: 'string' }],
				},
			},
			list: {
				type: 'object',
				optional: false, nullable: false,
				properties: {
					status: {
						type: 'string',
						optional: false, nullable: false,
						enum: noteOriginEngagementListStatuses,
					},
					syncedAt: { type: 'string', optional: false, nullable: true, format: 'date-time' },
					reactionComplete: { type: 'boolean', optional: false, nullable: false },
					renoteComplete: { type: 'boolean', optional: false, nullable: false },
					unresolvedUserCount: { type: 'integer', optional: false, nullable: false },
				},
			},
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: '032678c9-431d-49c5-a309-f160f47ce1e3',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		// true のとき、誰が付けたかの一覧の取得も（古ければ）裏で始める
		syncLists: { type: 'boolean', default: false },
	},
	required: ['noteId'],
} as const;

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private getterService: GetterService,
		private noteEntityService: NoteEntityService,
		private noteOriginEngagementService: NoteOriginEngagementService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const note = await this.getterService.getNote(ps.noteId).catch(err => {
				if (err.id === '9725d0ce-ba28-4dde-95a7-2cbb2c15de24') throw new ApiError(meta.errors.noSuchNote);
				throw err;
			});

			if (!await this.noteEntityService.isVisibleForMe(note, me.id)) {
				throw new ApiError(meta.errors.noSuchNote);
			}

			const view = await this.noteOriginEngagementService.get(note, { syncLists: ps.syncLists, requesterId: me.id });

			return {
				state: view.state,
				detail: view.detail,
				route: view.route,
				fetchedAt: view.fetchedAt?.toISOString() ?? null,
				reactionCount: view.reactionCount,
				renoteCount: view.renoteCount,
				reactions: view.reactions,
				reactionEmojis: view.reactionEmojis,
				list: {
					status: view.list.status,
					syncedAt: view.list.syncedAt?.toISOString() ?? null,
					reactionComplete: view.list.reactionComplete,
					renoteComplete: view.list.renoteComplete,
					unresolvedUserCount: view.list.unresolvedUserCount,
				},
			};
		});
	}
}
