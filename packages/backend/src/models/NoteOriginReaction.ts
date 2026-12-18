/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Entity, PrimaryColumn, Column, ManyToOne, JoinColumn, Index } from 'typeorm';
import { id } from './util/id.js';
import { MiNote } from './Note.js';
import { MiUser } from './User.js';
import type { NoteOriginEngagementRoute } from './NoteOriginEngagement.js';

/**
 * 発信元サーバーの一覧から持ってきたリアクション（参考情報）。
 * 同じ人の同じ投稿へのリアクションが連合で届いたら、この行は消して note_reaction を正とする。
 */
@Entity('note_origin_reaction')
@Index('IDX_note_origin_reaction_noteId_remoteKey', ['noteId', 'remoteKey'], { unique: true })
@Index('IDX_note_origin_reaction_userId', ['userId'])
// まだ登録できていない人の行を、投稿の新しい順に拾うための索引
@Index('IDX_note_origin_reaction_unresolved', ['noteId'], { where: '"userId" IS NULL' })
export class MiNoteOriginReaction {
	@PrimaryColumn(id())
	public id: string;

	@Column(id())
	public noteId: MiNote['id'];

	@ManyToOne(() => MiNote, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'noteId', foreignKeyConstraintName: 'FK_note_origin_reaction_note' })
	public note?: MiNote | null;

	/** このサーバーに登録できた場合だけ入る。 */
	@Column({ ...id(), nullable: true })
	public userId: MiUser['id'] | null;

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'userId', foreignKeyConstraintName: 'FK_note_origin_reaction_user' })
	public user?: MiUser | null;

	@Column('varchar', { length: 128 })
	public username: string;

	/** リアクションした人のサーバー。このサーバーの人ならこのサーバーの名前が入る。 */
	@Column('varchar', { length: 128 })
	public host: string;

	/** 同じ人を二重に持たないための鍵（小文字の `username@host`）。 */
	@Column('varchar', { length: 300 })
	public remoteKey: string;

	/** 発信元での ID（分かる場合）。 */
	@Column('varchar', { length: 128, nullable: true })
	public remoteId: string | null;

	/** その人の ActivityPub の actor の URI（発信元が教えた場合）。後から登録するときに使う。 */
	@Column('varchar', { length: 512, nullable: true })
	public actorUri: string | null;

	@Column('varchar', { length: 260 })
	public reaction: string;

	@Column('varchar', { length: 32 })
	public route: NoteOriginEngagementRoute;

	/** 発信元が答えた日時。答えないサーバーでは null。 */
	@Column('timestamp with time zone', { nullable: true })
	public reactedAt: Date | null;

	@Column('timestamp with time zone')
	public fetchedAt: Date;
}
