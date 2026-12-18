/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource } from 'typeorm';
import type { MiMeta } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { WebfingerService } from '@/core/WebfingerService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { ApResolverService } from '@/core/activitypub/ApResolverService.js';
import { FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import { isActor } from '@/core/activitypub/type.js';
import { LoggerService } from '@/core/LoggerService.js';
import type Logger from '@/logger.js';
import { StatusError } from '@/misc/status-error.js';
import { IdentifiableError } from '@/misc/identifiable-error.js';
import { normalizeOriginHost } from '@/misc/note-origin-counts.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import { NoteOriginEngagementMetricsService, type NoteOriginMetric } from '@/core/NoteOriginEngagementMetricsService.js';

/**
 * 登録できなかった理由。
 * - gone: 相手のサーバーにもういない（404・410）
 * - refused: 相手のサーバーに断られた（401・403）
 * - rateLimited: 頼みすぎと言われた（429）
 * - temporary: 時間切れ・通信の失敗・相手の不調（5xx）。間をおいて試し直す
 * - invalid: 答えの形がおかしい・名前が食い違う・登録できない種類
 * - noLookup: その人の場所（actor の URI）が分からない（WebFinger も `/@名前` も答えない）
 */
export const noteOriginActorFailureReasons = ['gone', 'refused', 'rateLimited', 'temporary', 'invalid', 'noLookup'] as const;
export type NoteOriginActorFailureReason = typeof noteOriginActorFailureReasons[number];

/**
 * しばらく人を取りに行かない相手のサーバーと、その理由。
 * - refused: 続けて断られた ／ rateLimited: 頼みすぎと言われた ／ unreachable: 続けて通信できなかった
 * - failing: 登録できない答え（もう居ない・中身がおかしい・場所が分からない）が続いた
 */
export const noteOriginActorHostPauseReasons = ['refused', 'rateLimited', 'unreachable', 'failing'] as const;
export type NoteOriginActorHostPauseReason = typeof noteOriginActorHostPauseReasons[number];

export type NoteOriginActorHostState = {
	host: string;
	reason: NoteOriginActorHostPauseReason;
	until: Date;
};

export type NoteOriginResolveSummary = {
	/** 登録を試した人数と、登録できた人数 */
	attempted: number;
	registered: number;
	failed: Record<NoteOriginActorFailureReason, number>;
	/** 1 日の上限に届いて、途中でやめたか */
	capReached: boolean;
	/** 登録できた人を結び付けた行の数 */
	linkedRows: number;
};

type PendingActor = {
	username: string;
	host: string;
	actorUri: string | null;
};

type SkipMark = {
	reason: NoteOriginActorFailureReason;
	count: number;
	until: number;
};

/** 新しい名前（前の版の noteOriginEngagement:unresolvable:* は一律 6 時間の印だったので、もう見ない） */
const SKIP_KEY_PREFIX = 'noteOriginEngagement:actorSkip:';
const HOSTS_KEY = 'noteOriginEngagement:actorHosts';
const RESOLVING_KEY_PREFIX = 'noteOriginEngagement:resolving:';
const RESOLVE_COOLDOWN_KEY_PREFIX = 'noteOriginEngagement:resolveCooldown:';

const MINUTE = 1000 * 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;

/** 登録できなかった人を、次に試すまでの間隔 */
const SKIP_MS: Record<Exclude<NoteOriginActorFailureReason, 'temporary'>, number> = {
	gone: DAY * 7,
	invalid: DAY,
	noLookup: DAY,
	// 相手のサーバーごと休む（HOST_PAUSE_MS）ので、人ごとの印は短くてよい
	refused: HOUR * 6,
	rateLimited: HOUR,
};
/** 一時的な失敗は、続くほど間隔を延ばす（1 回目・2 回目・3 回目以降） */
const SKIP_TEMPORARY_MS = [MINUTE * 15, HOUR, HOUR * 6];
/** 失敗の回数を覚えておく時間（この間に成功しなければ、次の失敗は続きとして数える） */
const SKIP_COUNT_TTL_MS = DAY * 2;

/** 相手のサーバーごと休む時間 */
const HOST_PAUSE_MS: Record<NoteOriginActorHostPauseReason, number> = {
	refused: DAY,
	rateLimited: HOUR,
	unreachable: HOUR,
	failing: HOUR * 6,
};
/** 同じサーバーで、この数だけ続けて断られたら・通信できなかったら、サーバーごと休む */
const HOST_REFUSED_AFTER = 2;
const HOST_UNREACHABLE_AFTER = 3;
/**
 * 同じサーバーで、登録できない答え（もう居ない・中身がおかしい・場所が分からない）がこの数だけ続いたら、サーバーごと休む。
 * 閉じたサーバーや、人の取り方が合わないサーバーに、1 日の上限を使い切られないようにするため
 * （1 人ずつなら普通にあることなので、断られた・通信できなかったときより多めに待つ）。
 */
const HOST_FAILING_AFTER = 8;
/** 同じ人を、別々の登録（誰かが開いた投稿・裏の定期取得）が同時に取りに行かないための印を持つ時間 */
const ACTOR_CLAIM_TTL_MS = MINUTE * 2;
const ACTOR_CLAIM_KEY_PREFIX = 'noteOriginEngagement:actorClaim:';

/** 同じサーバーの人を続けて取るときに空ける間隔 */
const REQUEST_GAP = 300;
/** 同時に取りに行く相手のサーバーの数（同じサーバーへは 1 人ずつ） */
const HOST_CONCURRENCY = 4;
/** 1 つのプロセスで同時に進める「誰かが開いた投稿の人の登録」の数 */
const MAX_ACTIVE_ON_DEMAND = 3;
/** 同じサーバーから 1 時間に取る人数の上限（上限の設定とは別の安全弁） */
const MAX_ATTEMPTS_PER_HOST_HOUR = 600;
/** 裏の定期取得が使ってよいのは、1 日の上限のこの割合まで（残りは、誰かが開いたときのために取っておく） */
const BACKGROUND_SHARE = 0.8;
/** 裏で登録するのは、この日数以内の投稿の一覧に出てきた人 */
const BACKGROUND_MAX_NOTE_AGE = DAY * 7;
/** 上限の判定に使う「直近 24 時間に試した人数」を、プロセスの中で覚えておく時間 */
const ATTEMPTS_CACHE_MS = 1000 * 10;
/** 誰かが開いた投稿の人を登録している印を持つ時間（終わったら消す。落ちたときのための期限） */
const RESOLVING_TTL_MS = MINUTE * 5;
/** 誰かが開いた投稿の人の登録を終えたら、同じ投稿ではしばらく始めない（開いている間、何度も呼ばれるため） */
const RESOLVE_COOLDOWN_MS = MINUTE * 2;
/** 登録を待っている人を一度に読む数の上限（前に失敗して間を空けている人を飛ばしながら、多くの一覧に出てくる順に見ていく） */
const PENDING_SCAN_LIMIT = 50000;

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function emptyFailures(): Record<NoteOriginActorFailureReason, number> {
	return { gone: 0, refused: 0, rateLimited: 0, temporary: 0, invalid: 0, noLookup: 0 };
}

const FAILURE_METRICS: Record<NoteOriginActorFailureReason, NoteOriginMetric> = {
	gone: 'resolveGone',
	refused: 'resolveRefused',
	rateLimited: 'resolveRateLimited',
	temporary: 'resolveTemporary',
	invalid: 'resolveInvalid',
	noLookup: 'resolveNoLookup',
};

/**
 * 登録の失敗を、試し直してよいかどうかで分ける。
 */
export function classifyActorResolveError(err: unknown): NoteOriginActorFailureReason {
	if (err instanceof StatusError) {
		if (err.statusCode === 404 || err.statusCode === 410) return 'gone';
		if (err.statusCode === 401 || err.statusCode === 403) return 'refused';
		if (err.statusCode === 429) return 'rateLimited';
		// 時間切れ・まだ早い、は間をおいて試し直す
		if (err.statusCode === 408 || err.statusCode === 425) return 'temporary';
		return err.isClientError ? 'invalid' : 'temporary';
	}
	// 連合を止めている相手・取り方の決まりに合わないもの
	if (err instanceof IdentifiableError) return 'invalid';
	const message = err instanceof Error ? err.message : String(err);
	if (/^(invalid Actor|bad Activity|invalid object|invalid response|Refusing to|unexpected schema|uri is not string|Validate content type)/.test(message)) return 'invalid';
	// 時間切れ・接続できない・名前を引けない、など
	return 'temporary';
}

/**
 * 発信元の一覧に出てきた人を、このサーバーのユーザーに結び付ける。
 *
 * - 一覧の行は、人を登録できていなくても先に保存してある（userId が空）。ここでは後から埋める。
 * - もう登録されている人（後から連合で来た人も含む）は、名前とサーバー名で突き合わせて埋める（通信なし）。
 * - 知らない人は、相手のサーバーから取ってきて登録する。直近 24 時間に試す人数には上限（サーバー設定）がある。
 * - 失敗は理由で分ける。相手にいない人は長く試さず、一時的な失敗は短い間隔で試し直す。
 */
@Injectable()
export class NoteOriginActorService {
	private logger: Logger;
	private attemptsCache: { value: number; at: number } | null = null;
	private activeOnDemand = 0;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,

		private idService: IdService,
		private utilityService: UtilityService,
		private federatedInstanceService: FederatedInstanceService,
		private webfingerService: WebfingerService,
		private apPersonService: ApPersonService,
		private apResolverService: ApResolverService,
		private metricsService: NoteOriginEngagementMetricsService,
		private loggerService: LoggerService,
	) {
		this.logger = this.loggerService.getLogger('note-origin-actor');
	}

	//#region もう登録されている人を結び付ける

	/**
	 * 一覧の行のうち、まだ人が結び付いていないものを、登録済みのユーザー（名前とサーバー名が同じ）に結び付ける。
	 * noteId を渡すとその投稿だけ、渡さなければ sinceNoteId より新しい投稿の行を全部見る。結び付けた行の数を返す。
	 */
	@bindThis
	public async linkKnownUsers(scope: { noteId: string } | { sinceNoteId: string }): Promise<number> {
		const where = 'noteId' in scope ? 'r."noteId" = $1' : 'r."noteId" > $1';
		const param = 'noteId' in scope ? scope.noteId : scope.sinceNoteId;
		let linked = 0;
		for (const table of ['note_origin_reaction', 'note_origin_renote']) {
			const result: [unknown[], number] = await this.db.query(`
				UPDATE "${table}" r SET "userId" = u."id"
				FROM "user" u
				WHERE r."userId" IS NULL AND ${where}
					AND u."host" = r."host" AND u."usernameLower" = lower(r."username")
			`, [param]);
			linked += result[1] ?? 0;
		}
		if (linked > 0) await this.metricsService.add({ linkedRows: linked });
		return linked;
	}

	/**
	 * 登録できたばかりの 1 人を、その投稿の一覧の行に結び付ける。
	 */
	private async linkActor(noteId: string, actor: PendingActor): Promise<number> {
		let linked = 0;
		for (const table of ['note_origin_reaction', 'note_origin_renote']) {
			const result: [unknown[], number] = await this.db.query(`
				UPDATE "${table}" r SET "userId" = u."id"
				FROM "user" u
				WHERE r."noteId" = $1 AND r."userId" IS NULL AND r."host" = $2 AND lower(r."username") = $3
					AND u."host" = $2 AND u."usernameLower" = $3
			`, [noteId, actor.host, actor.username]);
			linked += result[1] ?? 0;
		}
		if (linked > 0) await this.metricsService.add({ linkedRows: linked });
		return linked;
	}

	/**
	 * 裏の定期取得で見る範囲（この ID より新しい投稿）。
	 */
	@bindThis
	public backgroundSinceNoteId(): string {
		return this.idService.gen(Date.now() - BACKGROUND_MAX_NOTE_AGE);
	}

	/**
	 * その投稿の一覧に出てきた人のうち、まだ登録できていない人の数（リアクションとリノートを合わせて）。
	 */
	@bindThis
	public async countUnresolved(noteId: string): Promise<number> {
		// リアクションもリノートもした人は 1 人と数える
		const rows: { count: number }[] = await this.db.query(`
			SELECT COUNT(*)::int AS "count" FROM (
				SELECT "host", lower("username") FROM "note_origin_reaction" WHERE "noteId" = $1 AND "userId" IS NULL
				UNION
				SELECT "host", lower("username") FROM "note_origin_renote" WHERE "noteId" = $1 AND "userId" IS NULL
			) x
		`, [noteId]);
		return rows[0]?.count ?? 0;
	}

	/**
	 * 管理 API 向け: まだ登録できていない人の数（同じ人は 1 人と数える。裏で登録する範囲の投稿について）。
	 */
	@bindThis
	public async countPendingActors(): Promise<number> {
		const rows: { count: number }[] = await this.db.query(`
			SELECT COUNT(*)::int AS "count" FROM (
				SELECT "host", lower("username") FROM "note_origin_reaction" WHERE "userId" IS NULL AND "noteId" > $1
				UNION
				SELECT "host", lower("username") FROM "note_origin_renote" WHERE "userId" IS NULL AND "noteId" > $1
			) x
		`, [this.backgroundSinceNoteId()]);
		return rows[0]?.count ?? 0;
	}

	//#endregion

	//#region 知らない人を登録する

	/**
	 * 誰かが開いた投稿の人を、いま登録しているところか。
	 */
	@bindThis
	public async isResolving(noteId: string): Promise<boolean> {
		return await this.redisClient.exists(`${RESOLVING_KEY_PREFIX}${noteId}`) === 1;
	}

	/**
	 * 誰かが開いた投稿について、一覧に出てきた知らない人を登録する（裏で動かす。終わるまで isResolving が true）。
	 * 同じ投稿で既に動いている・終えたばかり・混んでいる、のときは何もしない。始めたら true。
	 * `force` は、一覧を取り直して行が増えたとき（終えたばかりでも、もう一度始める）。
	 */
	@bindThis
	public async startResolvingNote(noteId: string, opts: { maxActors: number; timeBudget: number; force?: boolean }): Promise<boolean> {
		if (this.meta.federation === 'none') return false;
		if (this.activeOnDemand >= MAX_ACTIVE_ON_DEMAND) return false;
		const cooldownKey = `${RESOLVE_COOLDOWN_KEY_PREFIX}${noteId}`;
		if (!opts.force && await this.redisClient.exists(cooldownKey) === 1) return false;

		// 登録する相手が居ない（登録しない設定・1 日の上限に届いている・全員が間を空けている）ときは、「登録中」の印を立てない
		// （立てると、開いている画面が、登録が進んでいると思って様子を見に来る）。後から登録された人の結び付けだけをしておく
		if (!await this.hasResolvableActors(noteId)) {
			await this.redisClient.set(cooldownKey, '1', 'PX', RESOLVE_COOLDOWN_MS).catch(() => {});
			trackPromise(this.linkKnownUsers({ noteId }).catch(err => {
				this.logger.warn(`failed to link actors of ${noteId}: ${err instanceof Error ? err.message : String(err)}`);
			}));
			return false;
		}

		const key = `${RESOLVING_KEY_PREFIX}${noteId}`;
		if (await this.redisClient.set(key, '1', 'PX', RESOLVING_TTL_MS, 'NX') !== 'OK') return false;

		this.activeOnDemand++;
		trackPromise((async () => {
			try {
				// 後から登録された人（ほかの投稿の取得で登録された人・連合で来た人）を先に埋める
				await this.linkKnownUsers({ noteId });
				await this.resolvePending({ noteId, maxActors: opts.maxActors, deadline: Date.now() + opts.timeBudget, background: false });
			} catch (err) {
				this.logger.warn(`failed to resolve actors of ${noteId}: ${err instanceof Error ? err.message : String(err)}`);
			} finally {
				this.activeOnDemand--;
				await this.redisClient.set(cooldownKey, '1', 'PX', RESOLVE_COOLDOWN_MS).catch(() => {});
				await this.redisClient.del(key).catch(() => {});
			}
		})());
		return true;
	}

	/**
	 * その投稿の一覧に、いま登録を試せる人が 1 人でも居るか。
	 */
	private async hasResolvableActors(noteId: string): Promise<boolean> {
		const cap = this.meta.noteOriginEngagementDailyNewUsers;
		if (cap <= 0) return false;
		if (await this.getAttemptsLast24h() >= cap) return false;
		const pausedHosts = await this.loadHostStates();
		return (await this.findPendingActors(noteId, 1, [...pausedHosts.keys()])).length > 0;
	}

	/**
	 * まだ登録できていない人を、相手のサーバーから取ってきて登録し、一覧の行に結び付ける。
	 * - noteId を渡すと、その投稿の一覧に出てきた人だけ（誰かが開いたとき）。
	 * - 渡さなければ、最近の投稿の一覧に出てきた人を、多くの一覧に出てくる順に（裏の定期取得）。
	 */
	@bindThis
	public async resolvePending(opts: { noteId?: string; maxActors: number; deadline: number; background: boolean }): Promise<NoteOriginResolveSummary> {
		const summary: NoteOriginResolveSummary = { attempted: 0, registered: 0, failed: emptyFailures(), capReached: false, linkedRows: 0 };
		// 上限が 0 のときは、新しい人を登録しない設定
		if (opts.maxActors <= 0 || this.meta.federation === 'none' || this.meta.noteOriginEngagementDailyNewUsers <= 0) return summary;

		const pausedHosts = await this.loadHostStates();
		const candidates = await this.findPendingActors(opts.noteId ?? null, opts.maxActors, [...pausedHosts.keys()]);
		if (candidates.length === 0) return summary;

		// 相手のサーバーごとに分ける（同じサーバーへは 1 人ずつ、間を空けて頼む）
		const byHost = new Map<string, PendingActor[]>();
		for (const actor of candidates) {
			const list = byHost.get(actor.host);
			if (list != null) list.push(actor); else byHost.set(actor.host, [actor]);
		}
		const groups = [...byHost.entries()];
		let next = 0;
		let left = opts.maxActors;

		const worker = async () => {
			while (next < groups.length) {
				const [host, actors] = groups[next++];
				if (!await this.isHostUsable(host)) continue;

				let refused = 0;
				let unreachable = 0;
				let failing = 0;
				for (const actor of actors) {
					if (summary.capReached || left <= 0 || Date.now() > opts.deadline) return;

					const key = `${actor.username}@${actor.host}`;
					// ほかの登録（別の投稿を開いた人・裏の定期取得）が、いま同じ人を取りに行っていれば、そちらに任せる
					const claimKey = `${ACTOR_CLAIM_KEY_PREFIX}${key}`;
					if (await this.redisClient.set(claimKey, '1', 'PX', ACTOR_CLAIM_TTL_MS, 'NX') !== 'OK') continue;

					let failure: NoteOriginActorFailureReason | null;
					try {
						if (!await this.takeHostBudget(host)) break;
						if (!await this.takeAttemptBudget(opts.background)) {
							summary.capReached = true;
							return;
						}
						left--;
						summary.attempted++;

						failure = await this.resolveOne(actor);
						if (failure != null) await this.markSkip(key, failure);
					} finally {
						// 失敗の印を付けてから放す（放した直後に、ほかの登録が同じ人を選ばないように）
						await this.redisClient.del(claimKey).catch(() => {});
					}

					if (failure == null) {
						summary.registered++;
						refused = 0;
						unreachable = 0;
						failing = 0;
						await this.clearSkip(key);
						await this.metricsService.add({ resolveRegistered: 1 });
						// 誰かが開いて待っている投稿は、登録できた人からすぐ一覧に出す（ほかの投稿の行は、最後にまとめて埋める）
						if (opts.noteId != null) {
							summary.linkedRows += await this.linkActor(opts.noteId, actor).catch(err => {
								this.logger.warn(`failed to link ${key}: ${err instanceof Error ? err.message : String(err)}`);
								return 0;
							});
						}
					} else {
						summary.failed[failure]++;
						await this.metricsService.add({ [FAILURE_METRICS[failure]]: 1 });
						await this.metricsService.addHost(host, failure);

						// 同じサーバーで続けて失敗したら、そのサーバーの残りの人は今回は取りに行かない
						if (failure === 'rateLimited') {
							await this.pauseHost(host, 'rateLimited');
							break;
						}
						refused = failure === 'refused' ? refused + 1 : 0;
						unreachable = failure === 'temporary' ? unreachable + 1 : 0;
						failing = failure === 'gone' || failure === 'invalid' || failure === 'noLookup' ? failing + 1 : 0;
						if (refused >= HOST_REFUSED_AFTER) {
							await this.pauseHost(host, 'refused');
							break;
						}
						if (unreachable >= HOST_UNREACHABLE_AFTER) {
							await this.pauseHost(host, 'unreachable');
							break;
						}
						if (failing >= HOST_FAILING_AFTER) {
							await this.pauseHost(host, 'failing');
							break;
						}
					}
					await sleep(REQUEST_GAP);
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(HOST_CONCURRENCY, groups.length) }, () => worker()));

		// 登録できた人を一覧の行に結び付ける。
		// - 裏の定期取得: 同じ人が出てくるほかの投稿の行も、範囲の中ならまとめて埋める
		// - 誰かが開いた投稿: その投稿の行だけ（1 人ずつ結び付け済み。取りこぼしが無いよう、もう一度だけ確かめる）。
		//   ほかの投稿の行は、その投稿が開かれたとき（startResolvingNote の最初）か、次の定期取得で埋まる。
		//   開くたびに広い範囲を書き換えると重く、一覧の入れ替えとぶつかるため
		if (summary.registered > 0) {
			const range = opts.noteId != null ? { noteId: opts.noteId } : { sinceNoteId: this.backgroundSinceNoteId() };
			summary.linkedRows += await this.linkKnownUsers(range).catch(err => {
				this.logger.warn(`failed to link resolved actors: ${err instanceof Error ? err.message : String(err)}`);
				return 0;
			});
		}

		return summary;
	}

	/**
	 * 登録を試す人を選ぶ。前に失敗して間を空けている人、休んでいるサーバーの人、連合を止めているサーバーの人は外す。
	 */
	private async findPendingActors(noteId: string | null, limit: number, pausedHosts: string[]): Promise<PendingActor[]> {
		const where = noteId != null ? '"noteId" = $1' : '"noteId" > $1';
		const rows: { host: string; username: string; actorUri: string | null }[] = await this.db.query(`
			SELECT x."host", x."username", MAX(x."actorUri") AS "actorUri"
			FROM (
				SELECT "host", lower("username") AS "username", "actorUri" FROM "note_origin_reaction" WHERE "userId" IS NULL AND ${where}
				UNION ALL
				SELECT "host", lower("username") AS "username", "actorUri" FROM "note_origin_renote" WHERE "userId" IS NULL AND ${where}
			) x
			WHERE NOT (x."host" = ANY($2::varchar[]))
			GROUP BY x."host", x."username"
			ORDER BY COUNT(*) DESC, x."host" ASC, x."username" ASC
			LIMIT $3
		`, [noteId ?? this.backgroundSinceNoteId(), pausedHosts, PENDING_SCAN_LIMIT]);

		const selfHost = normalizeOriginHost(this.config.host);
		const allowed = rows.filter(x => x.host !== selfHost && this.utilityService.isFederationAllowedHost(x.host));

		// 前に失敗して間を空けている人を飛ばしながら、要る数だけ集める
		// （失敗した人が上位にたまっても、その後ろの人まで届くように、順に見ていく）
		const result: PendingActor[] = [];
		const now = Date.now();
		for (let i = 0; i < allowed.length && result.length < limit; i += 500) {
			const chunk = allowed.slice(i, i + 500);
			const skips = await this.loadSkips(chunk.map(x => `${x.username}@${x.host}`));
			for (const actor of chunk) {
				const mark = skips.get(`${actor.username}@${actor.host}`);
				if (mark != null && mark.until > now) continue;
				result.push(actor);
				if (result.length >= limit) break;
			}
		}
		return result;
	}

	/**
	 * 1 人を登録する。できたら null、できなかったら理由を返す。
	 */
	private async resolveOne(actor: PendingActor): Promise<NoteOriginActorFailureReason | null> {
		const key = `${actor.username}@${actor.host}`;
		try {
			const uri = await this.lookupActorUri(actor);
			if (uri == null) return 'noLookup';
			if (this.utilityService.isUriLocal(uri) || !this.utilityService.isFederationAllowedUri(uri)) return 'invalid';

			const user = await this.apPersonService.resolvePerson(uri, undefined, { skipFeatured: true });
			// 発信元の言う名前・サーバーと食い違う人は結び付けない（行は名前とサーバー名で結び付ける）
			// （usernameLower は普段の読み出しでは取れない列なので、username から作る）
			if (user.host == null || user.host !== actor.host || user.username.toLowerCase() !== actor.username) {
				this.logger.debug(`resolved ${key} but got ${user.username}@${user.host}`);
				return 'invalid';
			}
			return null;
		} catch (err) {
			const reason = classifyActorResolveError(err);
			this.logger.debug(`failed to resolve ${key} (${reason}): ${err instanceof Error ? err.message : String(err)}`);
			return reason;
		}
	}

	/**
	 * その人の actor の URI を調べる。
	 * 発信元が教えていればそれを使い、無ければ WebFinger、WebFinger が使えないサーバーでは `https://サーバー/@名前` から取る。
	 */
	private async lookupActorUri(actor: PendingActor): Promise<string | null> {
		if (actor.actorUri != null && /^https:\/\//.test(actor.actorUri)) return actor.actorUri;

		try {
			const finger = await this.webfingerService.webfinger(`${actor.username}@${actor.host}`);
			const self = finger.links.find(link => link.rel != null && link.rel.toLowerCase() === 'self');
			if (typeof self?.href === 'string') return self.href;
		} catch (err) {
			// WebFinger を閉じているサーバーがある（その人が居ないときも 404）。頼みすぎ・相手の不調はそのまま失敗にする
			if (!(err instanceof StatusError) || !err.isClientError || err.statusCode === 429 || err.statusCode === 401 || err.statusCode === 403) throw err;
		}

		// Misskey・Mastodon とも、プロフィールのページを ActivityPub として頼めば actor が返る
		const resolver = await this.apResolverService.createResolver();
		let object;
		try {
			object = await resolver.resolve(`https://${actor.host}/@${actor.username}`, FetchAllowSoftFailMask.NonCanonicalId);
		} catch (err) {
			// ページはあるが ActivityPub として答えない相手は、場所が分からない扱い
			if (!(err instanceof StatusError) && classifyActorResolveError(err) === 'invalid') return null;
			throw err;
		}
		if (!isActor(object) || typeof object.id !== 'string') return null;
		if (typeof object.preferredUsername !== 'string' || object.preferredUsername.toLowerCase() !== actor.username) return null;
		return object.id;
	}

	//#endregion

	//#region 上限

	/**
	 * 直近 24 時間に登録を試した人数（管理 API 向け）。
	 */
	@bindThis
	public async getAttemptsLast24h(): Promise<number> {
		return await this.metricsService.readTotal('resolveAttempted', 24);
	}

	private async takeAttemptBudget(background: boolean): Promise<boolean> {
		const cap = this.meta.noteOriginEngagementDailyNewUsers;
		if (cap <= 0) return false;
		const limit = background ? Math.floor(cap * BACKGROUND_SHARE) : cap;

		const now = Date.now();
		if (this.attemptsCache == null || now - this.attemptsCache.at > ATTEMPTS_CACHE_MS) {
			this.attemptsCache = { value: await this.getAttemptsLast24h(), at: now };
		}
		if (this.attemptsCache.value >= limit) return false;

		this.attemptsCache.value++;
		await this.metricsService.add({ resolveAttempted: 1 });
		return true;
	}

	private async takeHostBudget(host: string): Promise<boolean> {
		const key = `noteOriginEngagement:actorHostAttempts:${host}:${Math.floor(Date.now() / HOUR)}`;
		const count = await this.redisClient.incr(key);
		if (count === 1) await this.redisClient.expire(key, 60 * 60 * 2);
		return count <= MAX_ATTEMPTS_PER_HOST_HOUR;
	}

	//#endregion

	//#region 間を空ける人・休むサーバー

	private async loadSkips(keys: string[]): Promise<Map<string, SkipMark>> {
		const result = new Map<string, SkipMark>();
		if (keys.length === 0) return result;
		const values = await this.redisClient.mget(keys.map(x => `${SKIP_KEY_PREFIX}${x}`));
		values.forEach((value, i) => {
			if (value == null) return;
			try {
				const mark = JSON.parse(value) as SkipMark;
				if (typeof mark.until === 'number') result.set(keys[i], mark);
			} catch {
				// 読めない印は無いものとして扱う
			}
		});
		return result;
	}

	private async markSkip(key: string, reason: NoteOriginActorFailureReason): Promise<void> {
		try {
			const redisKey = `${SKIP_KEY_PREFIX}${key}`;
			let count = 1;
			let wait: number;
			if (reason === 'temporary') {
				const prev = await this.redisClient.get(redisKey);
				if (prev != null) {
					try {
						const mark = JSON.parse(prev) as SkipMark;
						if (mark.reason === 'temporary' && typeof mark.count === 'number') count = mark.count + 1;
					} catch {
						// 読めなければ 1 回目として扱う
					}
				}
				wait = SKIP_TEMPORARY_MS[Math.min(count, SKIP_TEMPORARY_MS.length) - 1];
			} else {
				wait = SKIP_MS[reason];
			}
			const mark: SkipMark = { reason, count, until: Date.now() + wait };
			await this.redisClient.set(redisKey, JSON.stringify(mark), 'PX', Math.max(wait, SKIP_COUNT_TTL_MS));
		} catch {
			// 印を残せなくても続ける（次の回にもう一度試すだけ）
		}
	}

	private async clearSkip(key: string): Promise<void> {
		await this.redisClient.del(`${SKIP_KEY_PREFIX}${key}`).catch(() => {});
	}

	/**
	 * 管理 API 向け: しばらく人を取りに行かない相手のサーバー。
	 */
	@bindThis
	public async getPausedHosts(): Promise<NoteOriginActorHostState[]> {
		return [...(await this.loadHostStates()).values()].sort((a, b) => a.host.localeCompare(b.host));
	}

	private async loadHostStates(): Promise<Map<string, NoteOriginActorHostState>> {
		const raw = await this.redisClient.hgetall(HOSTS_KEY);
		const now = Date.now();
		const result = new Map<string, NoteOriginActorHostState>();
		const expired: string[] = [];
		for (const [host, json] of Object.entries(raw)) {
			try {
				const x = JSON.parse(json) as { reason: NoteOriginActorHostPauseReason; until: number };
				if (x.until <= now || !(x.reason in HOST_PAUSE_MS)) {
					expired.push(host);
					continue;
				}
				result.set(host, { host, reason: x.reason, until: new Date(x.until) });
			} catch {
				expired.push(host);
			}
		}
		if (expired.length > 0) await this.redisClient.hdel(HOSTS_KEY, ...expired);
		return result;
	}

	private async pauseHost(host: string, reason: NoteOriginActorHostPauseReason): Promise<void> {
		await this.redisClient.hset(HOSTS_KEY, host.toLowerCase(), JSON.stringify({ reason, until: Date.now() + HOST_PAUSE_MS[reason] })).catch(() => {});
	}

	/**
	 * 連合を止めていない・凍結していない相手か。
	 */
	private async isHostUsable(host: string): Promise<boolean> {
		if (!this.utilityService.isFederationAllowedHost(host)) return false;
		const instance = await this.federatedInstanceService.fetch(host).catch(() => null);
		return instance == null || instance.suspensionState === 'none';
	}

	//#endregion
}
