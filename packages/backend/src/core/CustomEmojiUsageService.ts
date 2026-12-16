/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { DI } from '@/di-symbols.js';
import { IdService } from '@/core/IdService.js';
import { bindThis } from '@/decorators.js';
import type { MiUser } from '@/models/User.js';

/** 数える期間（この日数より前のリアクションは数えない） */
export const CUSTOM_EMOJI_USAGE_WINDOW_DAYS = 365;
/** サーバー全体の集計を作り直す間隔 */
export const CUSTOM_EMOJI_USAGE_FRESH_MS = 1000 * 60 * 60 * 24;

const WINDOW_MS = 1000 * 60 * 60 * 24 * CUSTOM_EMOJI_USAGE_WINDOW_DAYS;
const REDIS_KEY = 'customEmojiUsage:server:v1';
const REDIS_LOCK_KEY = 'customEmojiUsage:server:lock';
// 作り直しに失敗しても古い集計を返せるよう、作り直す間隔より長く残す
const REDIS_TTL_SEC = 60 * 60 * 24 * 7;
const REDIS_LOCK_TTL_SEC = 120;
const STATEMENT_TIMEOUT_MS = 30_000;

export type ServerCustomEmojiUsage = {
	/** 集計した時刻（ミリ秒） */
	aggregatedAt: number;
	/** 使った人数の多い順 */
	emojis: { name: string; users: number; count: number; }[];
};

export type UserCustomEmojiUsage = { name: string; count: number; }[];

// ローカルの絵文字へのリアクションは `:name:`、リモートの絵文字は `:name@host:` で保存されている
const LOCAL_CUSTOM_REACTION_SQL = `r.reaction LIKE ':%:' AND r.reaction NOT LIKE '%@%'`;
const REACTION_NAME_SQL = `substring(r.reaction from 2 for char_length(r.reaction) - 2)`;

/**
 * カスタム絵文字がリアクションでどれだけ使われているかを数える。
 * 絵文字ピッカーの検索結果を、よく使われる順に並べるために使う。
 */
@Injectable()
export class CustomEmojiUsageService {
	private refreshing: Promise<ServerCustomEmojiUsage> | null = null;

	constructor(
		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,

		private idService: IdService,
	) {
	}

	/**
	 * サーバー全体（ローカルの利用者）の使用状況。
	 * 作り置きを返し、古くなっていたら裏で作り直す。作り置きが無いときだけ、その場で数える。
	 */
	@bindThis
	public async getServerUsage(): Promise<ServerCustomEmojiUsage> {
		const cached = await this.readCache();
		if (cached == null) return await this.refreshServerUsage();

		if (Date.now() - cached.aggregatedAt >= CUSTOM_EMOJI_USAGE_FRESH_MS) {
			this.refreshInBackground();
		}
		return cached;
	}

	/** サーバー全体の集計を作り直して保存する。同じプロセスの中では同時に 1 本しか走らせない。 */
	@bindThis
	public refreshServerUsage(): Promise<ServerCustomEmojiUsage> {
		this.refreshing ??= this.aggregateServerUsage()
			.then(async usage => {
				await this.redisClient.set(REDIS_KEY, JSON.stringify(usage), 'EX', REDIS_TTL_SEC);
				return usage;
			})
			.finally(() => {
				this.refreshing = null;
			});
		return this.refreshing;
	}

	/** 利用者 1 人の使用状況（回数の多い順）。 */
	@bindThis
	public async getUserUsage(userId: MiUser['id']): Promise<UserCustomEmojiUsage> {
		// サーバー全体と同じく、いまあるローカルの絵文字だけを返す
		const rows: { name: string; count: number; }[] = await this.db.query(`
			SELECT x.name, x.count
			FROM (
				SELECT ${REACTION_NAME_SQL} AS name, count(*)::int AS count
				FROM note_reaction r
				WHERE r."userId" = $1
					AND r.id > $2
					AND ${LOCAL_CUSTOM_REACTION_SQL}
				GROUP BY r.reaction
			) x
			INNER JOIN emoji e ON e.name = x.name AND e.host IS NULL
			ORDER BY x.count DESC, x.name ASC
		`, [userId, this.sinceId()]);
		return rows.map(row => ({ name: row.name, count: Number(row.count) }));
	}

	@bindThis
	private refreshInBackground(): void {
		// ほかのプロセスが作り直している間は何もしない
		this.redisClient.set(REDIS_LOCK_KEY, '1', 'EX', REDIS_LOCK_TTL_SEC, 'NX')
			.then(acquired => acquired === 'OK' ? this.refreshServerUsage() : null)
			.catch(() => { /* 古い集計を返し続け、次の呼び出しでやり直す */ });
	}

	@bindThis
	private async aggregateServerUsage(): Promise<ServerCustomEmojiUsage> {
		const aggregatedAt = Date.now();
		const rows: { name: string; users: number; count: number; }[] = await this.db.transaction(async manager => {
			await manager.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
			// いまあるローカルの絵文字だけを返す（消した絵文字の名前は出さない）
			return await manager.query(`
				SELECT x.name, x.users, x.count
				FROM (
					SELECT ${REACTION_NAME_SQL} AS name, count(DISTINCT r."userId")::int AS users, count(*)::int AS count
					FROM note_reaction r
					INNER JOIN "user" u ON u.id = r."userId"
					WHERE u.host IS NULL
						AND r.id > $1
						AND ${LOCAL_CUSTOM_REACTION_SQL}
					GROUP BY r.reaction
				) x
				INNER JOIN emoji e ON e.name = x.name AND e.host IS NULL
				ORDER BY x.users DESC, x.count DESC, x.name ASC
			`, [this.sinceId(aggregatedAt)]);
		});

		return {
			aggregatedAt,
			emojis: rows.map(row => ({ name: row.name, users: Number(row.users), count: Number(row.count) })),
		};
	}

	@bindThis
	private async readCache(): Promise<ServerCustomEmojiUsage | null> {
		const raw = await this.redisClient.get(REDIS_KEY);
		if (raw == null) return null;
		try {
			const parsed = JSON.parse(raw);
			if (typeof parsed?.aggregatedAt !== 'number' || !Array.isArray(parsed.emojis)) return null;
			return parsed as ServerCustomEmojiUsage;
		} catch {
			return null;
		}
	}

	@bindThis
	private sinceId(now = Date.now()): string {
		return this.idService.gen(now - WINDOW_MS);
	}
}
