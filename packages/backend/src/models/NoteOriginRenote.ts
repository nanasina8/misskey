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
 * 発信元サーバーの一覧から持ってきたリノート（参考情報）。投稿としては作らない。
 * 同じリノートが連合で届いたら、この行は消して note を正とする。
 */
@Entity('note_origin_renote')
@Index('IDX_note_origin_renote_noteId_remoteKey', ['noteId', 'remoteKey'], { unique: true })
@Index('IDX_note_origin_renote_userId', ['userId'])
// まだ登録できていない人の行を、投稿の新しい順に拾うための索引
@Index('IDX_note_origin_renote_unresolved', ['noteId'], { where: '"userId" IS NULL' })
export class MiNoteOriginRenote {
	@PrimaryColumn(id())
	public id: string;

	@Column(id())
	public noteId: MiNote['id'];

	@ManyToOne(() => MiNote, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'noteId', foreignKeyConstraintName: 'FK_note_origin_renote_note' })
	public note?: MiNote | null;

	/** このサーバーに登録できた場合だけ入る。 */
	@Column({ ...id(), nullable: true })
	public userId: MiUser['id'] | null;

	@ManyToOne(() => MiUser, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'userId', foreignKeyConstraintName: 'FK_note_origin_renote_user' })
	public user?: MiUser | null;

	@Column('varchar', { length: 128 })
	public username: string;

	@Column('varchar', { length: 128 })
	public host: string;

	/** 同じリノートを二重に持たないための鍵（リノートの URI。分からないサーバーでは `acct:username@host`）。 */
	@Column('varchar', { length: 600 })
	public remoteKey: string;

	/** リノートそのものの URI（分かる場合）。連合で届いたものと突き合わせるのに使う。 */
	@Column('varchar', { length: 512, nullable: true })
	public remoteUri: string | null;

	/** その人の ActivityPub の actor の URI（発信元が教えた場合）。後から登録するときに使う。 */
	@Column('varchar', { length: 512, nullable: true })
	public actorUri: string | null;

	@Column('boolean', { default: false })
	public isQuote: boolean;

	@Column('varchar', { length: 32 })
	public route: NoteOriginEngagementRoute;

	@Column('timestamp with time zone', { nullable: true })
	public renotedAt: Date | null;

	@Column('timestamp with time zone')
	public fetchedAt: Date;
}
