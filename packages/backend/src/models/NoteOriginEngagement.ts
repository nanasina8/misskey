/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Entity, PrimaryColumn, Column, ManyToOne, JoinColumn } from 'typeorm';
import { id } from './util/id.js';
import { MiNote } from './Note.js';

/**
 * どの経路で発信元サーバーから持ってきたか。
 * 連合（受信箱）で届いたものはこの表には入らない（note_reaction / note が正）。
 */
export const noteOriginEngagementRoutes = ['misskey-api', 'mastodon-api'] as const;
export type NoteOriginEngagementRoute = typeof noteOriginEngagementRoutes[number];

/**
 * 一覧の 1 件ずつに付ける経路。
 * local: このサーバーの人 / federation: 連合で届いた / それ以外: 発信元から参考として取った
 */
export const noteEngagementItemRoutes = ['local', 'federation', ...noteOriginEngagementRoutes] as const;
export type NoteEngagementItemRoute = typeof noteEngagementItemRoutes[number];

export const noteOriginEngagementStatuses = [
	'ok',
	/** 発信元が未ログインの閲覧を断っている（サーバー設定・ユーザー設定・401/403） */
	'restricted',
	/** 発信元に投稿がもう無い */
	'gone',
	/** 取り方が分からない種類のサーバー・URL */
	'unsupported',
	/** こちらの連合設定で相手を止めている */
	'notAllowed',
	/** 通信の失敗など。次回また試す */
	'error',
] as const;
export type NoteOriginEngagementStatus = typeof noteOriginEngagementStatuses[number];

export const noteOriginEngagementListStatuses = ['none', 'syncing', 'done', 'error'] as const;
export type NoteOriginEngagementListStatus = typeof noteOriginEngagementListStatuses[number];

/**
 * リモート投稿について、発信元サーバーが答えた反応の数（参考情報）。
 * 発信元の言い分であって、こちらでは確かめられない。人気順位やおすすめの計算には使わない。
 */
@Entity('note_origin_engagement')
export class MiNoteOriginEngagement {
	@PrimaryColumn(id())
	public noteId: MiNote['id'];

	@ManyToOne(() => MiNote, { onDelete: 'CASCADE' })
	@JoinColumn({ name: 'noteId', foreignKeyConstraintName: 'FK_note_origin_engagement_note' })
	public note?: MiNote | null;

	@Column('varchar', { length: 32, nullable: true })
	public route: NoteOriginEngagementRoute | null;

	@Column('varchar', { length: 32 })
	public status: NoteOriginEngagementStatus;

	@Column('varchar', { length: 512, nullable: true })
	public statusDetail: string | null;

	@Column('timestamp with time zone')
	public fetchedAt: Date;

	@Column('integer', { nullable: true })
	public reactionCount: number | null;

	@Column('integer', { nullable: true })
	public renoteCount: number | null;

	/** リアクションごとの数。キーはこのサーバーの書き方（`:name@host:` か Unicode 絵文字）。 */
	@Column('jsonb', { default: {} })
	public reactions: Record<string, number>;

	/** カスタム絵文字の画像 URL。キーは reactions と同じ。 */
	@Column('jsonb', { default: {} })
	public reactionEmojis: Record<string, string>;

	@Column('varchar', { length: 16, default: 'none' })
	public listStatus: NoteOriginEngagementListStatus;

	/** リアクションの一覧を最後に取った時刻（一覧の取得に失敗したときは、その時刻。すぐに取り直さないため）。 */
	@Column('timestamp with time zone', { nullable: true })
	public listSyncedAt: Date | null;

	/**
	 * リノートの一覧を最後に取った時刻。
	 * 裏の定期取得では、リノートの一覧を取らない投稿がある（Misskey 系は 1 件ごとの返事が重いため）。
	 * その分は、誰かが開いたときに取る。
	 */
	@Column('timestamp with time zone', { nullable: true })
	public renoteListSyncedAt: Date | null;

	/** 発信元の一覧を最後までめくれたか（上限で打ち切ったら false）。 */
	@Column('boolean', { default: false })
	public reactionListComplete: boolean;

	@Column('boolean', { default: false })
	public renoteListComplete: boolean;

	/** 一覧に出てきたが、まだこのサーバーに登録できていない人の数（一覧を保存した時点。今の数は行を数える）。 */
	@Column('integer', { default: 0 })
	public unresolvedUserCount: number;

	/** 一覧を取ったときの、発信元のリアクションの数。これより増えていたら、裏の定期取得で増えた分を取り足す。 */
	@Column('integer', { nullable: true })
	public listReactionCount: number | null;

	/** 発信元のリアクションの一覧で、最後に見たいちばん新しいもの（発信元での ID）。続きだけを取り足すのに使う。 */
	@Column('varchar', { length: 128, nullable: true })
	public reactionListCursor: string | null;

	/** 発信元のリノートの一覧で、最後に見たいちばん新しいもの（発信元での ID）。 */
	@Column('varchar', { length: 128, nullable: true })
	public renoteListCursor: string | null;

	/** 裏の定期取得をどこまで済ませたか（0: まだ／1: 1 時間後／2: 6 時間後／3: 24 時間後）。 */
	@Column('smallint', { default: 0 })
	public sweepStage: number;

	/** 発信元にだけある反応のうち、人気の点数（featuredOriginNotesRanking）に足した数。 */
	@Column('integer', { default: 0 })
	public rankingCredit: number;
}
