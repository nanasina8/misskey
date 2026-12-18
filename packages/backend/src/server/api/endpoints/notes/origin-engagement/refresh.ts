/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { NotesRepository } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { ApiError } from '@/server/api/error.js';
import { GetterService } from '@/server/api/GetterService.js';
import { NoteEntityService } from '@/core/entities/NoteEntityService.js';
import { NoteOriginEngagementService, type NoteOriginListTrigger } from '@/core/NoteOriginEngagementService.js';
import { DI } from '@/di-symbols.js';

export const meta = {
	tags: ['notes'],

	// 他サーバーへの通信が出るので、ログインしている人にだけ使わせる
	requireCredential: true,
	kind: 'read:account',

	limit: {
		duration: 1000 * 60 * 60,
		max: 1200,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			// 表示に使う数（他のサーバーの投稿は、発信元から取った数と連合で届いた数の大きい方）。notes/show と同じ形
			reactions: { type: 'object', optional: false, nullable: false, additionalProperties: { type: 'number' } },
			reactionEmojis: { type: 'object', optional: false, nullable: false, additionalProperties: { type: 'string' } },
			reactionLocalEmojis: { type: 'object', optional: false, nullable: false, additionalProperties: { type: 'string' } },
			reactionCount: { type: 'number', optional: false, nullable: false },
			renoteCount: { type: 'number', optional: false, nullable: false },
			// 誰が反応したかの一覧を、裏で取っているところか（終わったら一覧を読み直す）
			syncing: { type: 'boolean', optional: false, nullable: false },
			// 一覧に出てきた、まだ知らない人を登録しているところか（終わったら、もう一度一覧を読み直す）
			resolving: { type: 'boolean', optional: false, nullable: false },
		},
	},

	errors: {
		noSuchNote: {
			message: 'No such note.',
			code: 'NO_SUCH_NOTE',
			id: '87af05fe-ca00-4860-98e4-fed35a72fe4e',
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {
		noteId: { type: 'string', format: 'misskey:id' },
		// true のとき、誰が反応したかの一覧の取得も（古ければ）裏で始める
		syncLists: { type: 'boolean', default: false },
		// 一覧を取りに行くきっかけ。
		// open: 投稿の詳細を開いた（リアクションもリノートも取り、知らない人の登録も始める）
		// reactionsHover / renotesHover: リアクション／リノートにカーソルを乗せた（乗せた方の一覧だけを取る）
		trigger: { type: 'string', enum: ['open', 'reactionsHover', 'renotesHover'], default: 'open' },
	},
	required: ['noteId'],
} as const;

/**
 * 他のサーバーの投稿の反応を、発信元から取り直す（古ければ）。
 * 返すのは普通の投稿と同じ形の数だけで、どこから取ったかなどは返さない（それは管理者向けの notes/origin-engagement/show）。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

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

			const view = await this.noteOriginEngagementService.get(note, { syncLists: ps.syncLists, requesterId: me.id, trigger: ps.trigger satisfies NoteOriginListTrigger });

			// 取り直した数を投稿の行に書いたので、読み直して普通の投稿と同じように数を作る
			const fresh = await this.notesRepository.findOneBy({ id: note.id }) ?? note;
			const packed = await this.noteEntityService.pack(fresh, me, { detail: false });

			return {
				reactions: packed.reactions,
				reactionEmojis: packed.reactionEmojis,
				reactionLocalEmojis: packed.reactionLocalEmojis ?? {},
				reactionCount: packed.reactionCount,
				renoteCount: packed.renoteCount,
				// 信用しないサーバーは表示に混ぜないので、取っている途中でも待たせない
				syncing: view.state !== 'ignored' && view.list.status === 'syncing',
				resolving: view.state !== 'ignored' && view.list.resolving,
			};
		});
	}
}
