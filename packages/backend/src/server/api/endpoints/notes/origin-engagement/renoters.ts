/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { NotesRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { QueryService } from '@/core/QueryService.js';
import { NoteOriginEngagementQueryService } from '@/core/NoteOriginEngagementQueryService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['notes'],

	// notes/renotes と同じく、ログインしていなくても見られる
	requireCredential: false,

	res: {
		type: 'array',
		optional: false, nullable: false,
		items: {
			type: 'object',
			optional: false, nullable: false,
			properties: {
				id: { type: 'string', optional: false, nullable: false, format: 'id' },
				user: { type: 'object', optional: false, nullable: false, ref: 'UserLite' },
			},
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: '52eb0d0c-efeb-4964-a39f-4ae9a9313193',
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
		sinceDate: { type: 'integer' },
		untilDate: { type: 'integer' },
	},
	required: ['noteId'],
} as const;

/**
 * リノート（引用を含む）した人の一覧。notes/renotes と同じものに、他のサーバーの投稿では発信元から取ったリノート
 * （このサーバーに登録できている人の分）を普通のものとして混ぜる。信用しないサーバーの分は混ぜない。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private getterService: GetterService,
		private userEntityService: UserEntityService,
		private queryService: QueryService,
		private noteOriginEngagementQueryService: NoteOriginEngagementQueryService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const note = await this.getterService.getNote(ps.noteId).catch(err => {
				if (err.id === '9725d0ce-ba28-4dde-95a7-2cbb2c15de24') throw new ApiError(meta.errors.noSuchNote);
				throw err;
			});

			// ここから notes/renotes と同じ
			const query = this.queryService.makePaginationQuery(this.notesRepository.createQueryBuilder('note'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
				.andWhere('note.renoteId = :renoteId', { renoteId: note.id })
				.innerJoin('note.user', 'user')
				.leftJoin('note.reply', 'reply')
				.leftJoin('note.renote', 'renote')
				.leftJoin('reply.user', 'replyUser')
				.leftJoin('renote.user', 'renoteUser')
				.select(['note.id', 'note.userId']);

			this.queryService.generateVisibilityQuery(query, me);
			this.queryService.generateBaseNoteFilteringQuery(query, me);

			const renotes = await query.limit(ps.limit).getMany();
			const rows: { id: string; userId: string }[] = renotes.map(x => ({ id: x.id, userId: x.userId }));

			if (this.noteOriginEngagementQueryService.canMergeIntoDisplay(note)) {
				const originRows = await this.noteOriginEngagementQueryService.findOriginRenotesForDisplay(note, me, ps);
				for (const row of originRows) rows.push({ id: row.id, userId: row.userId! });
			}

			// makePaginationQuery と同じ向きに並べ直して、件数を揃える
			const ascending = (ps.sinceId != null && ps.untilId == null) || (ps.sinceId == null && ps.untilId == null && !!ps.sinceDate && !ps.untilDate);
			const page = rows
				.sort((a, b) => ascending ? (a.id < b.id ? -1 : 1) : (a.id < b.id ? 1 : -1))
				.slice(0, ps.limit);

			const users = new Map((await this.userEntityService.packMany([...new Set(page.map(x => x.userId))], me)).map(x => [x.id, x]));
			return page.flatMap(row => {
				const user = users.get(row.userId);
				return user != null ? [{ id: row.id, user }] : [];
			});
		});
	}
}
