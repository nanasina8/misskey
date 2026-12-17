/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { MiMeta, MiNote, MiUser, NoteOriginReactionsRepository, NoteOriginRenotesRepository } from '@/models/_.js';
import type { MiNoteOriginReaction } from '@/models/NoteOriginReaction.js';
import type { MiNoteOriginRenote } from '@/models/NoteOriginRenote.js';
import type { NoteEngagementItemRoute } from '@/models/NoteOriginEngagement.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { pureRenoteSql } from '@/misc/is-renote.js';
import { isOriginHostIgnored } from '@/misc/note-origin-counts.js';
import { CacheService } from '@/core/CacheService.js';
import { QueryService } from '@/core/QueryService.js';

export type MergedRenoteRow = {
	id: string;
	userId: string | null;
	username: string;
	host: string | null;
	route: NoteEngagementItemRoute;
	isQuote: boolean;
	uri: string | null;
	renotedAt: Date | null;
	fetchedAt: Date | null;
};

/**
 * 発信元から取った反応を、一覧の表示に混ぜるための問い合わせ。
 * 管理者向け（経路つき・未登録の人も出す）と、一般向け（普通の反応と同じ形・登録できている人だけ）で使う。
 */
@Injectable()
export class NoteOriginEngagementQueryService {
	constructor(
		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.noteOriginReactionsRepository)
		private noteOriginReactionsRepository: NoteOriginReactionsRepository,

		@Inject(DI.noteOriginRenotesRepository)
		private noteOriginRenotesRepository: NoteOriginRenotesRepository,

		private cacheService: CacheService,
		private queryService: QueryService,
	) {
	}

	/**
	 * 一般の表示に、発信元から取った分を混ぜてよい投稿か（機能が止まっている・このサーバーの投稿・信用しないサーバーは混ぜない）。
	 */
	@bindThis
	public canMergeIntoDisplay(note: Pick<MiNote, 'userHost'>): boolean {
		if (!this.meta.enableNoteOriginEngagement || note.userHost == null) return false;
		return !isOriginHostIgnored(this.meta.noteOriginEngagementIgnoredHosts, note.userHost);
	}

	/**
	 * notes/reactions に混ぜる、発信元から取ったリアクション。登録できている人だけで、notes/reactions と同じ絞り込み・ページ送りにする。
	 * 同じ人のリアクションが連合で届いていれば、そちらが正なので出さない。
	 */
	@bindThis
	public async findOriginReactionsForDisplay(
		note: MiNote,
		me: { id: MiUser['id'] } | null,
		ps: { type?: string | null; types?: string[]; limit: number; sinceId?: string; untilId?: string; sinceDate?: number; untilDate?: number },
	): Promise<MiNoteOriginReaction[]> {
		const query = this.queryService.makePaginationQuery(this.noteOriginReactionsRepository.createQueryBuilder('origin'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
			.andWhere('origin.noteId = :noteId', { noteId: note.id })
			.andWhere('origin.userId IS NOT NULL')
			.andWhere('NOT EXISTS (SELECT 1 FROM "note_reaction" "known" WHERE "known"."noteId" = origin."noteId" AND "known"."userId" = origin."userId")');

		// 参考の表はこのサーバーの絵文字も `:name@.:` の形で持つので、渡された形のまま比べる
		if (ps.types) {
			query.andWhere('origin.reaction IN (:...types)', { types: ps.types });
		} else if (ps.type) {
			query.andWhere('origin.reaction = :type', { type: ps.type });
		}

		if (me != null) {
			const mutedUserIds = await this.cacheService.userMutingsCache.fetch(me.id);
			if (mutedUserIds.size > 0) {
				query.andWhere('origin.userId NOT IN (:...mutedUserIds)', { mutedUserIds: [...mutedUserIds] });
			}
		}

		return await query.limit(ps.limit).getMany();
	}

	/**
	 * 一般のリノートした人の一覧に混ぜる、発信元から取ったリノート。登録できている人だけで、notes/renotes と同じ絞り込み
	 * （凍結された人・ブロックしたサーバー・自分がミュートしている人とサーバー・自分をブロックしている人を除く）とページ送りにする。
	 * 同じ人のリノートが連合で届いていれば、そちらが正なので出さない。
	 */
	@bindThis
	public async findOriginRenotesForDisplay(
		note: MiNote,
		me: { id: MiUser['id'] } | null,
		ps: { limit: number; sinceId?: string; untilId?: string; sinceDate?: number; untilDate?: number },
	): Promise<MiNoteOriginRenote[]> {
		const query = this.queryService.makePaginationQuery(this.noteOriginRenotesRepository.createQueryBuilder('origin'), ps.sinceId, ps.untilId, ps.sinceDate, ps.untilDate)
			.innerJoin('origin.user', 'user')
			.andWhere('origin.noteId = :noteId', { noteId: note.id })
			.andWhere('user.isSuspended = FALSE')
			.andWhere('NOT EXISTS (SELECT 1 FROM "note" "known" WHERE "known"."renoteId" = origin."noteId" AND ("known"."userId" = origin."userId" OR "known"."uri" = origin."remoteUri"))');

		if (this.meta.blockedHosts.length > 0) {
			query.andWhere('origin.host NOT ILIKE ALL(ARRAY[:...blockedHosts])', { blockedHosts: this.meta.blockedHosts.flatMap(x => [x, `%.${x}`]) });
		}

		if (me != null) {
			query
				.andWhere('origin.userId NOT IN (SELECT "muteeId" FROM "muting" WHERE "muterId" = :meId)', { meId: me.id })
				.andWhere('origin.userId NOT IN (SELECT "blockerId" FROM "blocking" WHERE "blockeeId" = :meId)')
				.andWhere('NOT (COALESCE((SELECT "mutedInstances" FROM "user_profile" WHERE "userId" = :meId), \'[]\'::jsonb) ? origin.host)');
		}

		return await query.limit(ps.limit).getMany();
	}

	/**
	 * 管理者向けのリノートの一覧。このサーバーにあるリノート（公開・ホームのみ）と、発信元から取ったリノートを 1 本にする。
	 * notes/renotes と同じく、凍結された人・自分をブロックしている人・ブロックしたサーバー・ミュートした人とサーバーは出さない。
	 */
	@bindThis
	public async listRenotes(
		note: MiNote,
		me: { id: MiUser['id'] },
		opts: { limit: number; sinceId?: string; untilId?: string; includeOrigin: boolean; registeredOnly: boolean },
	): Promise<MergedRenoteRow[]> {
		const params: unknown[] = [note.id];
		const param = (value: unknown) => {
			params.push(value);
			return `$${params.length}`;
		};

		const meParam = param(me.id);

		// フォロワー限定・指名のリノートは、見られる人が限られるので出さない
		let localWhere = `n."renoteId" = $1 AND n."visibility" IN ('public', 'home')`;
		// 同じ人のリノートが連合で届いていれば、そちらが正なので参考の行は出さない（取り直すまでの間の重なりを防ぐ）
		let originWhere = opts.includeOrigin ? `o."noteId" = $1 AND NOT EXISTS (
			SELECT 1 FROM "note" n2
			INNER JOIN "user" u2 ON u2."id" = n2."userId"
			WHERE n2."renoteId" = o."noteId"
				AND (n2."userId" = o."userId" OR n2."uri" = o."remoteUri" OR (u2."host" IS NOT NULL AND 'acct:' || u2."usernameLower" || '@' || u2."host" = o."remoteKey"))
		)` : 'FALSE';
		if (opts.registeredOnly) originWhere += ' AND o."userId" IS NOT NULL';

		localWhere += ` AND u."isSuspended" = FALSE AND NOT EXISTS (SELECT 1 FROM "blocking" b WHERE b."blockerId" = n."userId" AND b."blockeeId" = ${meParam})`;
		originWhere += ` AND NOT EXISTS (SELECT 1 FROM "user" ou WHERE ou."id" = o."userId" AND ou."isSuspended")`;
		originWhere += ` AND NOT EXISTS (SELECT 1 FROM "blocking" b WHERE b."blockerId" = o."userId" AND b."blockeeId" = ${meParam})`;

		if (this.meta.blockedHosts.length > 0) {
			const blocked = param(this.meta.blockedHosts.flatMap(x => [x, `%.${x}`]));
			localWhere += ` AND (u."host" IS NULL OR u."host" NOT ILIKE ALL(${blocked}::varchar[]))`;
			originWhere += ` AND o."host" NOT ILIKE ALL(${blocked}::varchar[])`;
		}

		const mutedInstances = `COALESCE((SELECT p."mutedInstances" FROM "user_profile" p WHERE p."userId" = ${meParam}), '[]'::jsonb)`;
		localWhere += ` AND (u."host" IS NULL OR NOT (${mutedInstances} ? u."host"))`;
		originWhere += ` AND NOT (${mutedInstances} ? o."host")`;

		const mutedUserIds = await this.cacheService.userMutingsCache.fetch(me.id);
		if (mutedUserIds.size > 0) {
			const muted = param([...mutedUserIds]);
			localWhere += ` AND NOT (n."userId" = ANY(${muted}::varchar[]))`;
			originWhere += ` AND (o."userId" IS NULL OR NOT (o."userId" = ANY(${muted}::varchar[])))`;
		}

		let outerWhere = 'TRUE';
		if (opts.untilId != null) outerWhere += ` AND x."id" < ${param(opts.untilId)}`;
		if (opts.sinceId != null) outerWhere += ` AND x."id" > ${param(opts.sinceId)}`;
		// makePaginationQuery と同じく、sinceId だけのときは古い順
		const order = opts.sinceId != null && opts.untilId == null ? 'ASC' : 'DESC';

		return await this.db.query(`
			SELECT * FROM (
				SELECT n."id", n."userId", u."username", u."host",
					CASE WHEN u."host" IS NULL THEN 'local' ELSE 'federation' END AS "route",
					NOT (${pureRenoteSql('n')}) AS "isQuote",
					n."uri", NULL::timestamptz AS "renotedAt", NULL::timestamptz AS "fetchedAt"
				FROM "note" n
				INNER JOIN "user" u ON u."id" = n."userId"
				WHERE ${localWhere}
				UNION ALL
				SELECT o."id", o."userId", o."username", o."host", o."route", o."isQuote", o."remoteUri", o."renotedAt", o."fetchedAt"
				FROM "note_origin_renote" o
				WHERE ${originWhere}
			) x
			WHERE ${outerWhere}
			ORDER BY x."id" ${order}
			LIMIT ${param(opts.limit)}
		`, params);
	}
}
