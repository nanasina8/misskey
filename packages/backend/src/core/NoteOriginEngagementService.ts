/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { In, DataSource } from 'typeorm';
import type {
	MiMeta,
	MiNote,
	NoteOriginEngagementsRepository,
	NoteOriginReactionsRepository,
	NoteOriginRenotesRepository,
	NoteReactionsRepository,
	NotesRepository,
	UsersRepository,
} from '@/models/_.js';
import type { MiNoteOriginEngagement, NoteOriginEngagementListStatus, NoteOriginEngagementRoute, NoteOriginEngagementStatus } from '@/models/NoteOriginEngagement.js';
import type { MiNoteOriginReaction } from '@/models/NoteOriginReaction.js';
import type { MiNoteOriginRenote } from '@/models/NoteOriginRenote.js';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import { FederatedInstanceService } from '@/core/FederatedInstanceService.js';
import { WebfingerService } from '@/core/WebfingerService.js';
import { ApPersonService } from '@/core/activitypub/models/ApPersonService.js';
import { LoggerService } from '@/core/LoggerService.js';
import type Logger from '@/logger.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import { pureRenoteSql } from '@/misc/is-renote.js';
import { isOriginHostIgnored, normalizeOriginHost } from '@/misc/note-origin-counts.js';
import { FeaturedService } from '@/core/FeaturedService.js';
import type { NoteOriginCounts } from '@/models/Note.js';
import {
	actorKey,
	detectOriginTarget,
	parseMastodonAccountPage,
	parseMastodonBulkStats,
	parseMastodonEmojiReactionPage,
	parseMastodonStatusStats,
	parseMisskeyBulkStats,
	parseMisskeyNoteStats,
	parseMisskeyReactionPage,
	parseMisskeyRenotePage,
	parseNextLink,
	type OriginActor,
	type OriginBulkStats,
	type OriginReactionItem,
	type OriginRenoteItem,
	type OriginStats,
	type OriginTarget,
} from '@/misc/note-origin-engagement.js';

/** 数を取り直すまでの間隔 */
const STATS_TTL_OK = 1000 * 60 * 10;
/** 通信の失敗はすぐ試し直せるように短くする */
const STATS_TTL_ERROR = 1000 * 60 * 2;
/** 断られた・無い・取り方が分からない、は当分変わらないので長くする */
const STATS_TTL_SETTLED = 1000 * 60 * 60 * 6;

/** 一覧を取り直すまでの間隔 */
const LIST_TTL = 1000 * 60 * 10;
/** まだ登録を試していない人が残っているときは、続きを早めに頼めるようにする */
const LIST_TTL_WHEN_UNRESOLVED = 1000 * 60 * 2;
/** 一覧の取得に失敗したときは、少し空けてから試し直す */
const LIST_TTL_ERROR = 1000 * 60 * 2;
/** 一覧の取得 1 回に使ってよい時間 */
const LIST_TIME_BUDGET = 1000 * 60 * 4;
/** 時間切れの判定は通信の合間にしかしないので、鍵は使ってよい時間より十分長く持つ */
const LIST_LOCK_TTL = 1000 * 60 * 10;

/** 1 回の取得でめくるページ数の上限（Misskey は 1 ページ 100 件、Mastodon は 80 件） */
const MAX_REACTION_PAGES = 20;
const MAX_RENOTE_PAGES = 10;
const MISSKEY_PAGE_SIZE = 100;
const MASTODON_PAGE_SIZE = 80;

/** 一覧の取得を始めてよい回数の、1 時間あたりの上限（開く人ごと・発信元ごと） */
const MAX_LIST_SYNCS_PER_USER_HOUR = 60;
const MAX_LIST_SYNCS_PER_ORIGIN_HOUR = 300;
/** 1 つのプロセスで同時に走らせる一覧の取得の数 */
const MAX_ACTIVE_LIST_SYNCS = 4;

/** 1 回の取得で新しく登録する人数の上限（1 人あたり相手サーバーに数回の通信が出る） */
const MAX_NEW_USERS_PER_SYNC = 100;
/** 同じ発信元の一覧から新しく登録する人数の、1 時間あたりの上限 */
const MAX_NEW_USERS_PER_ORIGIN_HOUR = 300;
/** 登録できなかった人は、しばらく試し直さない */
const UNRESOLVABLE_TTL_SEC = 60 * 60 * 6;
const USER_RESOLVE_CONCURRENCY = 3;

/** 同じサーバーへ続けて頼むときに空ける間隔 */
const REQUEST_GAP = 300;
const REQUEST_TIMEOUT = 8000;
/** 同じサーバーへの頼みごとを待たせてよい数。超えたら断る（遅い相手に引きずられないため） */
const MAX_HOST_QUEUE = 40;
/** 未ログインを断るサーバーには、しばらく頼まない */
const RESTRICTED_HOST_TTL = 1000 * 60 * 60;

/**
 * 裏の定期取得。誰も開いていない投稿も、投稿からこれだけたったところで 1 回ずつ数を取る（はなみTL が人気の投稿を見つけられるように）。
 * minEngagement は、それまでに取れていた発信元の反応（リアクション＋リノート）がこの数以上の投稿だけを取るしきい値。
 * 24 時間後も絞らない。6 時間後に 0 件でも後から伸びる投稿があり、24 時間後の分は 1・6 時間後の分と同じ問い合わせにまとめて入るので、
 * 全部取っても問い合わせはあまり増えない（2026-12 に misskey.io の投稿で測定: 5 件以上に絞ると 6〜24 時間の伸びの 7% を取りこぼし、
 * 絞らなくても問い合わせは 14% 増えるだけだった）。
 */
const SWEEP_STAGES = [
	{ stage: 1, afterMs: 1000 * 60 * 60, maxAgeMs: 1000 * 60 * 60 * 48, minEngagement: 0 },
	{ stage: 2, afterMs: 1000 * 60 * 60 * 6, maxAgeMs: 1000 * 60 * 60 * 48, minEngagement: 0 },
	{ stage: 3, afterMs: 1000 * 60 * 60 * 24, maxAgeMs: 1000 * 60 * 60 * 72, minEngagement: 0 },
] as const;
/** 1 回の定期取得で、段階ごとに拾う投稿の数の上限（新しい順） */
const SWEEP_MAX_NOTES_PER_STAGE = 3000;
/** 1 回の定期取得で出す頼みごとの数の上限（全体・相手ごと） */
const SWEEP_MAX_REQUESTS_PER_RUN = 600;
const SWEEP_MAX_REQUESTS_PER_HOST = 10;
/** まとめ取得の無い相手には、こちらに反応が 1 件でもある投稿だけ 1 件ずつ頼む（1 回の定期取得で相手ごとにこの数まで） */
const SWEEP_SINGLE_PER_HOST = 10;
/** まとめ取得の無い相手で、1 件ずつの取得がこの数だけ続けて失敗したら、その回はやめてしばらく頼まない */
const SWEEP_SINGLE_FAILURES_PER_HOST = 3;
const SWEEP_HOST_CONCURRENCY = 6;
const SWEEP_TIME_BUDGET = 1000 * 60 * 20;
const SWEEP_LOCK_TTL = 1000 * 60 * 25;
/** まとめ取得 1 回に入れる投稿の数（Misskey の notes/show-partial-bulk は 100、Mastodon の statuses?id[] は 20 まで） */
const MISSKEY_BULK_SIZE = 100;
const MASTODON_BULK_SIZE = 20;
/** 裏の定期取得から、しばらく外す相手（まとめ取得が無い・断られた・頼みすぎた・失敗した） */
const SWEEP_HOST_SKIP_MS = {
	noBulk: 1000 * 60 * 60 * 24,
	restricted: 1000 * 60 * 60 * 24,
	rateLimited: 1000 * 60 * 60,
	error: 1000 * 60 * 30,
} as const;
const SWEEP_HOSTS_KEY = 'noteOriginEngagement:sweepHosts';
const SWEEP_RUNS_KEY = 'noteOriginEngagement:sweepRuns';
/** 定期取得の記録を残す数（30 分ごとなので 2 日分） */
const SWEEP_RUNS_KEEP = 96;
const SWEEP_LOCK_KEY = 'lock:noteOriginEngagementSweep';
/** 取ってから 1 週間たった記録は消す（表示用の数は note."originCounts" に残る。人の一覧を取った投稿の記録は残す） */
const ENGAGEMENT_ROW_TTL = 1000 * 60 * 60 * 24 * 7;
const ENGAGEMENT_PRUNE_BATCH = 5000;

/** 人気の点数に足すのは、発信元にだけある反応のうち 1 投稿あたりこの数まで（ここに重みがかかる） */
const RANKING_CREDIT_CAP = 100;
/** 人気の点数に足すのは、投稿から 3 日以内（連合で届いたリアクションと同じ） */
const RANKING_MAX_AGE = 1000 * 60 * 60 * 24 * 3;

export type NoteOriginSweepHostReason = keyof typeof SWEEP_HOST_SKIP_MS;

export type NoteOriginSweepHostState = {
	host: string;
	reason: NoteOriginSweepHostReason;
	until: Date;
};

export type NoteOriginSweepRun = {
	startedAt: Date;
	finishedAt: Date;
	/** 取る時期が来ていた投稿の数 */
	due: number;
	/** 発信元に問い合わせた投稿の数と、そのうち答えが返った数・返らなかった数 */
	checked: number;
	found: number;
	missing: number;
	/** 開いたときに取ってあったので、問い合わせずに済ませた数 */
	alreadyFresh: number;
	requests: { bulk: number; single: number; failed: number };
	/** 外していた相手の数（まとめ取得が無い・断られた・頼みすぎた・失敗した） */
	hostsSkipped: number;
	/** 人気の点数に足した数の合計（重みをかける前） */
	credited: number;
	/** 頼みごとの上限・時間切れで、取りきれなかったか */
	truncated: boolean;
};

type SweepCandidate = {
	note: Pick<MiNote, 'id' | 'uri' | 'userHost' | 'visibility' | 'replyId' | 'reactions'>;
	target: OriginTarget;
	stage: number;
	localReactionCount: number;
	hasLocalSignal: boolean;
	prev: {
		sweepStage: number;
		status: NoteOriginEngagementStatus | null;
		fetchedAt: Date;
		originRenoteCount: number | null;
		rankingCredit: number;
	} | null;
};

/** disabled: 機能が止まっている／notApplicable: 対象外の投稿／ignored: 管理者が信用しないサーバーにしている */
export type NoteOriginEngagementState = 'disabled' | 'notApplicable' | 'ignored' | NoteOriginEngagementStatus;

export type NoteOriginEngagementView = {
	state: NoteOriginEngagementState;
	detail: string | null;
	route: NoteOriginEngagementRoute | null;
	fetchedAt: Date | null;
	reactionCount: number | null;
	renoteCount: number | null;
	reactions: Record<string, number>;
	reactionEmojis: Record<string, string>;
	list: {
		status: NoteOriginEngagementListStatus;
		syncedAt: Date | null;
		reactionComplete: boolean;
		renoteComplete: boolean;
		unresolvedUserCount: number;
	};
};

type StatsResult = {
	route: NoteOriginEngagementRoute | null;
	status: NoteOriginEngagementStatus;
	statusDetail: string | null;
	stats: OriginStats | null;
};

type OriginResponse = {
	status: number;
	json: unknown;
	link: string | null;
};

/** 発信元が、未ログインの人には一覧を見せないと答えた */
class OriginRestrictedError extends Error {}

const RELEASE_LOCK_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/**
 * 1 つの相手の候補を、段階（遅い段階から）を交互に並べ直す。
 * 1 回に頼める数には上限があるので、新しい投稿（1 時間）が多い相手でも 6 時間・24 時間の分が後回しにされ続けないようにする。
 */
function interleaveByStage(items: SweepCandidate[]): SweepCandidate[] {
	const queues = new Map<number, SweepCandidate[]>();
	for (const item of items) {
		const queue = queues.get(item.stage);
		if (queue == null) queues.set(item.stage, [item]); else queue.push(item);
	}
	const ordered = [...queues.entries()].sort((a, b) => b[0] - a[0]).map(x => x[1]);
	const result: SweepCandidate[] = [];
	for (let i = 0; result.length < items.length; i++) {
		for (const queue of ordered) {
			if (i < queue.length) result.push(queue[i]);
		}
	}
	return result;
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function errorCodeOf(json: unknown): string | null {
	if (typeof json !== 'object' || json === null) return null;
	const error = (json as { error?: unknown }).error;
	if (typeof error !== 'object' || error === null) return null;
	const code = (error as { code?: unknown }).code;
	return typeof code === 'string' ? code.slice(0, 64) : null;
}

/**
 * リモート投稿の反応（数・リアクション・リノート）を、発信元サーバーの公開 API から参考情報として取りに行く。
 *
 * - 取ったものは専用の表に置き、どの経路で取ったか（route）を残す。note_reaction / note には混ぜない。
 * - 発信元の言い分で、こちらでは確かめられない。人気順位やおすすめの計算には使わない。
 * - 同じものが連合で届いたら、届いた方を正として参考の行は消す（ReactionService / NoteCreateService 側）。
 * - 未ログインを断るサーバーには取りに行かない（回避しない）。
 */
@Injectable()
export class NoteOriginEngagementService {
	private logger: Logger;
	private hostChains = new Map<string, Promise<unknown>>();
	private hostQueueSizes = new Map<string, number>();
	private restrictedHosts = new Map<string, number>();
	private statsInflight = new Map<string, Promise<MiNoteOriginEngagement>>();
	private activeListSyncs = 0;

	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.usersRepository)
		private usersRepository: UsersRepository,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		@Inject(DI.noteReactionsRepository)
		private noteReactionsRepository: NoteReactionsRepository,

		@Inject(DI.noteOriginEngagementsRepository)
		private noteOriginEngagementsRepository: NoteOriginEngagementsRepository,

		@Inject(DI.noteOriginReactionsRepository)
		private noteOriginReactionsRepository: NoteOriginReactionsRepository,

		@Inject(DI.noteOriginRenotesRepository)
		private noteOriginRenotesRepository: NoteOriginRenotesRepository,

		private idService: IdService,
		private utilityService: UtilityService,
		private httpRequestService: HttpRequestService,
		private federatedInstanceService: FederatedInstanceService,
		private webfingerService: WebfingerService,
		private apPersonService: ApPersonService,
		private featuredService: FeaturedService,
		private loggerService: LoggerService,
	) {
		this.logger = this.loggerService.getLogger('note-origin-engagement');
	}

	/**
	 * 管理者が、発信元から取った反応を信用しないサーバーにしているか。
	 */
	@bindThis
	public isHostIgnored(host: string): boolean {
		return isOriginHostIgnored(this.meta.noteOriginEngagementIgnoredHosts, host);
	}

	/**
	 * 発信元から取りに行く対象の投稿か。
	 */
	@bindThis
	public isApplicable(note: Pick<MiNote, 'userHost' | 'uri' | 'visibility' | 'localOnly'>): boolean {
		return note.userHost != null
			&& note.uri != null
			&& !note.localOnly
			&& (note.visibility === 'public' || note.visibility === 'home');
	}

	/**
	 * 発信元の数を返す。古ければ取り直す（数の取得は 1 回の通信なので待つ）。
	 * `syncLists` のときは、誰が付けたかの一覧の取得も裏で始める（こちらは待たない）。
	 */
	@bindThis
	public async get(note: MiNote, opts: { syncLists?: boolean; requesterId?: string | null } = {}): Promise<NoteOriginEngagementView> {
		if (!this.meta.enableNoteOriginEngagement) return this.emptyView('disabled');
		if (!this.isApplicable(note)) return this.emptyView('notApplicable');

		// 信用しないサーバーには取りに行かない。取ってあった分は、管理者が確かめられるようにそのまま返す
		if (this.isHostIgnored(note.userHost!)) {
			const stored = await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id });
			if (stored == null) return this.emptyView('ignored');
			return { ...this.toView(stored, await this.effectiveListStatus(stored)), state: 'ignored' };
		}

		let row = await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id });

		if (row == null || this.isStatsStale(row)) {
			row = await this.refreshStatsOnce(note, row);
		}

		let listStatus = await this.effectiveListStatus(row);

		if (opts.syncLists && row.status === 'ok' && listStatus !== 'syncing' && this.isListStale(row, listStatus)) {
			const target = detectOriginTarget(note.uri);
			// 一覧を断られた相手には、しばらく頼まない
			if (target != null && !this.isHostRestricted(target.host)) {
				const token = await this.acquireListLock(note.id);
				if (token == null) {
					listStatus = 'syncing';
				} else if (this.activeListSyncs >= MAX_ACTIVE_LIST_SYNCS || !await this.takeListSyncBudget(opts.requesterId ?? null, target.host)) {
					// 混んでいる・頼まれすぎ。今回は取りに行かず、今ある一覧を返す
					await this.releaseListLock(note.id, token).catch(() => {});
				} else {
					await this.noteOriginEngagementsRepository.update({ noteId: note.id }, { listStatus: 'syncing' });
					listStatus = 'syncing';
					// fedibird などの絵文字リアクションは、数に ❤ 以外があるときだけ人の一覧を頼む
					const hasEmojiReactions = Object.keys(row.reactions).some(x => x !== '❤');
					trackPromise(this.syncLists(note, target, token, { hasEmojiReactions }));
				}
			}
		}

		return this.toView(row, listStatus);
	}

	//#region 数

	private isStatsStale(row: MiNoteOriginEngagement): boolean {
		const age = Date.now() - row.fetchedAt.getTime();
		if (row.status === 'ok') return age > STATS_TTL_OK;
		if (row.status === 'error') return age > STATS_TTL_ERROR;
		return age > STATS_TTL_SETTLED;
	}

	private isListStale(row: MiNoteOriginEngagement, listStatus: NoteOriginEngagementListStatus): boolean {
		// 「取得中」のまま鍵が切れている（プロセスが途中で落ちた）なら、すぐ取り直してよい
		if (row.listStatus === 'syncing' && listStatus === 'error') return true;
		if (row.listSyncedAt == null) return true;
		const age = Date.now() - row.listSyncedAt.getTime();
		if (listStatus === 'error') return age > LIST_TTL_ERROR;
		return age > (row.unresolvedUserCount > 0 ? LIST_TTL_WHEN_UNRESOLVED : LIST_TTL);
	}

	/**
	 * 同じ投稿を同時に何人も開いても、発信元へは 1 回だけ頼む。
	 */
	private refreshStatsOnce(note: MiNote, prev: MiNoteOriginEngagement | null): Promise<MiNoteOriginEngagement> {
		const inflight = this.statsInflight.get(note.id);
		if (inflight != null) return inflight;

		const promise = this.refreshStats(note, prev).finally(() => {
			this.statsInflight.delete(note.id);
		});
		this.statsInflight.set(note.id, promise);
		return promise;
	}

	private async refreshStats(note: MiNote, prev: MiNoteOriginEngagement | null): Promise<MiNoteOriginEngagement> {
		const result = await this.fetchStats(note).catch((err): StatsResult => {
			this.logger.warn(`failed to fetch stats of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
			return {
				route: detectOriginTarget(note.uri)?.route ?? null,
				status: 'error',
				statusDetail: (err instanceof Error ? err.message : String(err)).slice(0, 500),
				stats: null,
			};
		});

		const now = new Date();
		// 失敗したときは、前に取れていた数を消さずに残す（状態だけ更新する）
		const keepPrev = result.stats == null && prev != null;

		const values = {
			noteId: note.id,
			route: result.route,
			status: result.status,
			statusDetail: result.statusDetail,
			fetchedAt: now,
			reactionCount: keepPrev ? prev.reactionCount : (result.stats?.reactionCount ?? null),
			renoteCount: keepPrev ? prev.renoteCount : (result.stats?.renoteCount ?? null),
			reactions: keepPrev ? prev.reactions : (result.stats?.reactions ?? {}),
			reactionEmojis: keepPrev ? prev.reactionEmojis : (result.stats?.reactionEmojis ?? {}),
		};

		// 一覧まわりの列（listStatus など）は values に入れていないので、既にある行では変わらない
		try {
			await this.noteOriginEngagementsRepository.upsert(values, ['noteId']);

			// 表示に使う数は投稿の行にも持つ（タイムラインで投稿を返すたびに別の表を引かなくて済むように）
			if (result.stats != null) {
				await this.saveOriginCounts(note.id, {
					reactions: result.stats.reactions,
					reactionEmojis: result.stats.reactionEmojis,
					renoteCount: result.stats.renoteCount,
				});
				await this.creditRanking(note, result.stats.reactionCount, prev?.rankingCredit ?? 0, prev?.fetchedAt ?? null);
			} else if (result.status === 'gone') {
				// 発信元で消えている。数は当てにならないので表示に使わない
				await this.saveOriginCounts(note.id, null);
			}
		} catch (err) {
			this.logger.warn(`failed to save stats of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
			// 発信元の答えを保存できなかった（形がおかしいなど）。失敗として残し、開くたびに取りに行かないようにする
			const failed = {
				...values,
				status: 'error' as const,
				statusDetail: 'failed to save the response',
				reactionCount: prev?.reactionCount ?? null,
				renoteCount: prev?.renoteCount ?? null,
				reactions: prev?.reactions ?? {},
				reactionEmojis: prev?.reactionEmojis ?? {},
			};
			try {
				await this.noteOriginEngagementsRepository.upsert(failed, ['noteId']);
			} catch {
				// 投稿が消えた直後などで書けない。保存せずにこの回だけ返す
				return this.unsavedRow(failed, prev);
			}
		}

		return await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id }) ?? this.unsavedRow(values, prev);
	}

	private async saveOriginCounts(noteId: string, counts: NoteOriginCounts | null): Promise<void> {
		await this.notesRepository.update({ id: noteId }, { originCounts: counts }).catch(err => {
			this.logger.warn(`failed to save origin counts of ${noteId}: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	private unsavedRow(
		values: Pick<MiNoteOriginEngagement, 'noteId' | 'route' | 'status' | 'statusDetail' | 'fetchedAt' | 'reactionCount' | 'renoteCount' | 'reactions' | 'reactionEmojis'>,
		prev: MiNoteOriginEngagement | null,
	): MiNoteOriginEngagement {
		return {
			...values,
			listStatus: prev?.listStatus ?? 'none',
			listSyncedAt: prev?.listSyncedAt ?? null,
			reactionListComplete: prev?.reactionListComplete ?? false,
			renoteListComplete: prev?.renoteListComplete ?? false,
			unresolvedUserCount: prev?.unresolvedUserCount ?? 0,
			sweepStage: prev?.sweepStage ?? 0,
			rankingCredit: prev?.rankingCredit ?? 0,
		};
	}

	private async fetchStats(note: MiNote): Promise<StatsResult> {
		const target = detectOriginTarget(note.uri);
		if (target == null) {
			return { route: null, status: 'unsupported', statusDetail: 'unknown uri format', stats: null };
		}

		const denied = await this.checkHost(target, note);
		if (denied != null) return { route: target.route, ...denied, stats: null };

		const host = target.host;

		if (target.route === 'misskey-api') {
			const res = await this.request(host, `https://${host}/api/notes/show`, { noteId: target.remoteId });

			if (res.status === 200) {
				const stats = parseMisskeyNoteStats(res.json, host, this.selfHost);
				if (stats == null) return { route: target.route, status: 'unsupported', statusDetail: 'unexpected response', stats: null };
				return { route: target.route, status: 'ok', statusDetail: null, stats };
			}

			const code = errorCodeOf(res.json);
			if (code === 'NO_SUCH_NOTE') return { route: target.route, status: 'gone', statusDetail: code, stats: null };
			if (code === 'CONTENT_RESTRICTED_BY_SERVER' || code === 'CREDENTIAL_REQUIRED' || res.status === 401) {
				this.markHostRestricted(host);
				return { route: target.route, status: 'restricted', statusDetail: code ?? `http ${res.status}`, stats: null };
			}
			if (code === 'CONTENT_RESTRICTED_BY_USER' || res.status === 403) {
				return { route: target.route, status: 'restricted', statusDetail: code ?? `http ${res.status}`, stats: null };
			}
			if (res.status === 404 && code == null) {
				return { route: target.route, status: 'unsupported', statusDetail: 'no such api', stats: null };
			}
			if (res.status === 404 || res.status === 410) {
				return { route: target.route, status: 'gone', statusDetail: code ?? `http ${res.status}`, stats: null };
			}
			return { route: target.route, status: 'error', statusDetail: `http ${res.status}${code ? ` ${code}` : ''}`, stats: null };
		}

		// mastodon-api
		const res = await this.request(host, `https://${host}/api/v1/statuses/${target.remoteId}`);

		if (res.status === 200) {
			const stats = parseMastodonStatusStats(res.json, host, this.selfHost);
			if (stats == null) return { route: target.route, status: 'unsupported', statusDetail: 'unexpected response', stats: null };
			return { route: target.route, status: 'ok', statusDetail: null, stats };
		}
		if (res.status === 401) {
			this.markHostRestricted(host);
			return { route: target.route, status: 'restricted', statusDetail: 'http 401', stats: null };
		}
		if (res.status === 403) return { route: target.route, status: 'restricted', statusDetail: 'http 403', stats: null };
		if (res.status === 404 || res.status === 410) return { route: target.route, status: 'gone', statusDetail: `http ${res.status}`, stats: null };
		return { route: target.route, status: 'error', statusDetail: `http ${res.status}`, stats: null };
	}

	/**
	 * 取りに行ってよい相手かを確かめる。だめなら理由を返す。
	 */
	private async checkHost(target: OriginTarget, note: MiNote): Promise<{ status: NoteOriginEngagementStatus; statusDetail: string } | null> {
		// 投稿の URI と投稿者のサーバーが食い違うものは扱わない
		if (note.userHost == null || normalizeOriginHost(target.host) !== normalizeOriginHost(note.userHost)) {
			return { status: 'unsupported', statusDetail: 'uri host mismatch' };
		}

		if (this.meta.federation === 'none' || !this.utilityService.isFederationAllowedHost(target.host)) {
			return { status: 'notAllowed', statusDetail: 'federation not allowed' };
		}

		const instance = await this.federatedInstanceService.fetch(target.host);
		if (instance != null && instance.suspensionState !== 'none') {
			return { status: 'notAllowed', statusDetail: `instance ${instance.suspensionState}` };
		}

		if (this.isHostRestricted(target.host)) return { status: 'restricted', statusDetail: 'host declines visitors' };

		return null;
	}

	private isHostRestricted(host: string): boolean {
		const restrictedUntil = this.restrictedHosts.get(host);
		if (restrictedUntil == null) return false;
		if (restrictedUntil > Date.now()) return true;
		this.restrictedHosts.delete(host);
		return false;
	}

	private markHostRestricted(host: string): void {
		if (this.restrictedHosts.size > 5000) this.restrictedHosts.clear();
		this.restrictedHosts.set(host, Date.now() + RESTRICTED_HOST_TTL);
	}

	/**
	 * 発信元にだけある反応（発信元の数 − このサーバーが知っている数）を、はなみTL の人気の点数に足す。
	 * 前に足した分（rankingCredit）との差だけ足し、減っても引かない。足した数を返す（足さなかったら 0）。
	 * 投稿の行は先に保存しておくこと。失敗しても投げない（点数が少し足りなくなるだけ）。
	 *
	 * 開いたときの取り直しと裏の定期取得が同じ投稿で重なることがあるので、
	 * 「前に足した分」は手元の値を信じず、行の値と比べて入れ替えられたときだけ足す（二重に足さない）。
	 */
	private async creditRanking(
		note: Pick<MiNote, 'id' | 'userHost' | 'visibility' | 'replyId' | 'reactions'>,
		originReactionCount: number,
		knownCredit: number,
		prevFetchedAt: Date | null,
	): Promise<number> {
		if (note.userHost == null || this.isHostIgnored(note.userHost)) return 0;
		if ((note.visibility !== 'public' && note.visibility !== 'home') || note.replyId != null) return 0;
		const noteTime = this.idService.parse(note.id).date.getTime();
		const now = Date.now();
		if (now - noteTime > RANKING_MAX_AGE) return 0;

		const known = Object.values(note.reactions).reduce((a, b) => a + b, 0);
		const target = Math.min(RANKING_CREDIT_CAP, Math.max(0, originReactionCount - known));
		// 足した分は減らさないので、前に読んだ値で届いていれば今の値でも届いている
		if (target <= knownCredit) return 0;

		try {
			let expected = knownCredit;
			let delta = 0;
			for (let attempt = 0; attempt < 3; attempt++) {
				const result = await this.noteOriginEngagementsRepository.update({ noteId: note.id, rankingCredit: expected }, { rankingCredit: target });
				if (result.affected === 1) {
					delta = target - expected;
					break;
				}
				// ほかの経路が先に足した。今の値を読み直す
				const row = await this.noteOriginEngagementsRepository.findOne({ select: { rankingCredit: true }, where: { noteId: note.id } });
				if (row == null || row.rankingCredit >= target) return 0;
				expected = row.rankingCredit;
			}
			if (delta <= 0) return 0;

			// 前に取ったとき（初めてなら投稿のとき）から今までの間に付いた反応として、その真ん中の時刻に積む
			const since = Math.max(prevFetchedAt?.getTime() ?? noteTime, noteTime);
			await this.featuredService.updateOriginNotesRanking(note.id, delta, Math.floor((since + now) / 2));
			return delta;
		} catch (err) {
			this.logger.warn(`failed to credit ranking of ${note.id}: ${err instanceof Error ? err.message : String(err)}`);
			return 0;
		}
	}

	//#endregion

	//#region 裏の定期取得

	/**
	 * 誰も開いていない投稿も、投稿から 1 時間・6 時間・24 時間たったところで数を取る（定期ジョブから呼ぶ）。
	 * 相手ごとにまとめ取得（Misskey: notes/show-partial-bulk、Mastodon: statuses?id[]）で頼み、1 件ずつは頼まない。
	 * まとめ取得の無い相手には、こちらに反応が 1 件でもある投稿だけ 1 件ずつ頼む。
	 */
	@bindThis
	public async sweep(): Promise<NoteOriginSweepRun | null> {
		if (!this.meta.enableNoteOriginEngagement || !this.meta.enableNoteOriginEngagementSweep || this.meta.federation === 'none') return null;

		const token = randomUUID();
		if (await this.redisClient.set(SWEEP_LOCK_KEY, token, 'PX', SWEEP_LOCK_TTL, 'NX') !== 'OK') return null;

		const run: NoteOriginSweepRun = {
			startedAt: new Date(),
			finishedAt: new Date(),
			due: 0,
			checked: 0,
			found: 0,
			missing: 0,
			alreadyFresh: 0,
			requests: { bulk: 0, single: 0, failed: 0 },
			hostsSkipped: 0,
			credited: 0,
			truncated: false,
		};

		try {
			const hostStates = await this.loadSweepHostStates();
			const skipHosts = [...hostStates.values()].filter(x => x.reason !== 'noBulk').map(x => x.host);
			const noBulkHosts = [...hostStates.values()].filter(x => x.reason === 'noBulk').map(x => x.host);
			run.hostsSkipped = hostStates.size;

			const candidates = await this.findSweepCandidates(skipHosts, noBulkHosts);
			run.due = candidates.length;

			// 開いたときなどに、この段階の時刻より後で取ってあれば問い合わせない
			const fresh: SweepCandidate[] = [];
			const byHost = new Map<string, SweepCandidate[]>();
			for (const candidate of candidates) {
				const stageAfter = SWEEP_STAGES.find(x => x.stage === candidate.stage)!.afterMs;
				const noteTime = this.idService.parse(candidate.note.id).date.getTime();
				if (candidate.prev != null && candidate.prev.status === 'ok' && candidate.prev.fetchedAt.getTime() >= noteTime + stageAfter) {
					fresh.push(candidate);
					continue;
				}
				const key = `${candidate.target.route} ${candidate.target.host}`;
				const list = byHost.get(key) ?? [];
				list.push(candidate);
				byHost.set(key, list);
			}
			for (const [key, list] of byHost) byHost.set(key, interleaveByStage(list));

			if (fresh.length > 0) {
				run.alreadyFresh = fresh.length;
				await this.saveSweepStages(fresh);
			}

			await this.db.query(`
				DELETE FROM "note_origin_engagement" WHERE "noteId" IN (
					SELECT "noteId" FROM "note_origin_engagement" WHERE "fetchedAt" < $1 AND "listStatus" = 'none' LIMIT $2
				)
			`, [new Date(Date.now() - ENGAGEMENT_ROW_TTL), ENGAGEMENT_PRUNE_BATCH]);

			const deadline = Date.now() + SWEEP_TIME_BUDGET;
			const budget = { requests: SWEEP_MAX_REQUESTS_PER_RUN };
			const groups = [...byHost.values()];
			let next = 0;
			const worker = async () => {
				while (next < groups.length) {
					const group = groups[next++];
					if (Date.now() > deadline || budget.requests <= 0) {
						run.truncated = true;
						return;
					}
					await this.sweepHost(group, hostStates.get(group[0].target.host.toLowerCase())?.reason === 'noBulk', budget, deadline, run).catch(err => {
						this.logger.warn(`sweep of ${group[0].target.host} failed: ${err instanceof Error ? err.message : String(err)}`);
					});
				}
			};
			await Promise.all(Array.from({ length: SWEEP_HOST_CONCURRENCY }, worker));
		} finally {
			run.finishedAt = new Date();
			await this.redisClient.eval(RELEASE_LOCK_SCRIPT, 1, SWEEP_LOCK_KEY, token).catch(() => {});
			await this.redisClient.multi()
				.lpush(SWEEP_RUNS_KEY, JSON.stringify(run))
				.ltrim(SWEEP_RUNS_KEY, 0, SWEEP_RUNS_KEEP - 1)
				.exec()
				.catch(() => {});
		}

		this.logger.info(`sweep: due=${run.due} checked=${run.checked} found=${run.found} requests=${run.requests.bulk}+${run.requests.single} failed=${run.requests.failed} credited=${run.credited}${run.truncated ? ' (truncated)' : ''}`);
		return run;
	}

	/** 管理画面向け: 最近の定期取得の記録（新しい順） */
	@bindThis
	public async getSweepRuns(): Promise<NoteOriginSweepRun[]> {
		const rows = await this.redisClient.lrange(SWEEP_RUNS_KEY, 0, SWEEP_RUNS_KEEP - 1);
		return rows.flatMap(row => {
			try {
				const x = JSON.parse(row) as NoteOriginSweepRun & { startedAt: string; finishedAt: string };
				return [{ ...x, startedAt: new Date(x.startedAt), finishedAt: new Date(x.finishedAt) }];
			} catch {
				return [];
			}
		});
	}

	/** 管理画面向け: 裏の定期取得から外している相手 */
	@bindThis
	public async getSweepHostStates(): Promise<NoteOriginSweepHostState[]> {
		return [...(await this.loadSweepHostStates()).values()].sort((a, b) => a.host.localeCompare(b.host));
	}

	private async loadSweepHostStates(): Promise<Map<string, NoteOriginSweepHostState>> {
		const raw = await this.redisClient.hgetall(SWEEP_HOSTS_KEY);
		const now = Date.now();
		const result = new Map<string, NoteOriginSweepHostState>();
		const expired: string[] = [];
		for (const [host, json] of Object.entries(raw)) {
			try {
				const x = JSON.parse(json) as { reason: NoteOriginSweepHostReason; until: number };
				if (x.until <= now || !(x.reason in SWEEP_HOST_SKIP_MS)) {
					expired.push(host);
					continue;
				}
				result.set(host, { host, reason: x.reason, until: new Date(x.until) });
			} catch {
				expired.push(host);
			}
		}
		if (expired.length > 0) await this.redisClient.hdel(SWEEP_HOSTS_KEY, ...expired);
		return result;
	}

	private async markSweepHost(host: string, reason: NoteOriginSweepHostReason): Promise<void> {
		await this.redisClient.hset(SWEEP_HOSTS_KEY, host.toLowerCase(), JSON.stringify({ reason, until: Date.now() + SWEEP_HOST_SKIP_MS[reason] }));
	}

	private async findSweepCandidates(skipHosts: string[], noBulkHosts: string[]): Promise<SweepCandidate[]> {
		const now = Date.now();
		const byId = new Map<string, SweepCandidate>();
		const instanceChecks = new Map<string, Promise<boolean>>();
		const isSweepableHost = (host: string): Promise<boolean> => {
			let check = instanceChecks.get(host);
			if (check == null) {
				check = (async () => {
					if (this.isHostIgnored(host) || !this.utilityService.isFederationAllowedHost(host) || this.isHostRestricted(host)) return false;
					const instance = await this.federatedInstanceService.fetch(host);
					return instance == null || instance.suspensionState === 'none';
				})();
				instanceChecks.set(host, check);
			}
			return check;
		};

		for (const def of SWEEP_STAGES) {
			const rows: {
				id: string; uri: string; userHost: string; visibility: MiNote['visibility']; replyId: string | null;
				reactions: Record<string, number>; localRenoteCount: number; localReactionCount: number;
				sweepStage: number | null; status: NoteOriginEngagementStatus | null; fetchedAt: Date | null; originRenoteCount: number | null; rankingCredit: number | null;
			}[] = await this.db.query(`
				SELECT n."id", n."uri", n."userHost", n."visibility", n."replyId", n."reactions",
					n."renoteCount" AS "localRenoteCount",
					(SELECT COALESCE(SUM(v."value"::int), 0) FROM jsonb_each_text(n."reactions") v)::int AS "localReactionCount",
					e."sweepStage", e."status", e."fetchedAt", e."renoteCount" AS "originRenoteCount", e."rankingCredit"
				FROM "note" n
				LEFT JOIN "note_origin_engagement" e ON e."noteId" = n."id"
				WHERE n."id" > $1 AND n."id" < $2
					AND n."userHost" IS NOT NULL
					AND NOT (n."userHost" = ANY($3::varchar[]))
					AND n."uri" IS NOT NULL
					AND n."visibility" IN ('public', 'home')
					AND n."localOnly" = FALSE
					AND n."replyId" IS NULL
					AND NOT (${pureRenoteSql('n')})
					AND (n."uri" ~ '^https://[^/?#]+/notes/[a-zA-Z0-9]{8,64}$' OR n."uri" ~ '^https://[^/?#]+/users/[^/?#]+/statuses/[0-9]{1,32}$')
					AND (NOT (n."userHost" = ANY($4::varchar[])) OR n."reactions" <> '{}'::jsonb OR n."renoteCount" > 0)
					AND COALESCE(e."sweepStage", 0) < $5
					AND (e."status" IS NULL OR e."status" IN ('ok', 'error'))
					AND COALESCE(e."reactionCount", 0) + COALESCE(e."renoteCount", 0) >= $6
				ORDER BY n."id" DESC
				LIMIT $7
			`, [this.idService.gen(now - def.maxAgeMs), this.idService.gen(now - def.afterMs), skipHosts, noBulkHosts, def.stage, def.minEngagement, SWEEP_MAX_NOTES_PER_STAGE]);

			for (const row of rows) {
				const existing = byId.get(row.id);
				if (existing != null) {
					existing.stage = Math.max(existing.stage, def.stage);
					continue;
				}
				const target = detectOriginTarget(row.uri);
				if (target == null || normalizeOriginHost(target.host) !== normalizeOriginHost(row.userHost)) continue;
				if (!await isSweepableHost(row.userHost)) continue;
				byId.set(row.id, {
					note: { id: row.id, uri: row.uri, userHost: row.userHost, visibility: row.visibility, replyId: row.replyId, reactions: row.reactions },
					target,
					stage: def.stage,
					localReactionCount: row.localReactionCount,
					hasLocalSignal: row.localReactionCount > 0 || row.localRenoteCount > 0,
					prev: row.fetchedAt != null ? {
						sweepStage: row.sweepStage ?? 0,
						status: row.status,
						fetchedAt: new Date(row.fetchedAt),
						originRenoteCount: row.originRenoteCount,
						rankingCredit: row.rankingCredit ?? 0,
					} : null,
				});
			}
		}

		return [...byId.values()];
	}

	/**
	 * 1 つの相手の分。まとめ取得で頼み、まとめ取得が無ければ（こちらに反応がある投稿だけ）1 件ずつ頼む。
	 */
	private async sweepHost(items: SweepCandidate[], noBulk: boolean, budget: { requests: number }, deadline: number, run: NoteOriginSweepRun): Promise<void> {
		const { host, route } = items[0].target;

		if (noBulk) {
			const notes = await this.notesRepository.findBy({ id: In(items.filter(x => x.hasLocalSignal).slice(0, SWEEP_SINGLE_PER_HOST).map(x => x.note.id)) });
			let failures = 0;
			for (const note of notes) {
				if (Date.now() > deadline || budget.requests <= 0) {
					run.truncated = true;
					return;
				}
				budget.requests--;
				run.requests.single++;
				run.checked++;
				const item = items.find(x => x.note.id === note.id)!;
				const prev = await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id });
				const row = await this.refreshStatsOnce(note, prev);
				if (row.status === 'ok') run.found++; else run.missing++;
				if (row.status === 'restricted') {
					await this.markSweepHost(host, 'restricted');
					return;
				}
				if (row.status === 'error') {
					run.requests.failed++;
					failures++;
				} else {
					failures = 0;
				}
				// 失敗したら、この段階はもう 1 度だけ（次の回に）試す。2 度続けて失敗したら諦めて進める
				if (row.status !== 'error' || prev?.status === 'error') {
					await this.noteOriginEngagementsRepository.update({ noteId: note.id }, { sweepStage: item.stage }).catch(() => {});
				}
				if (failures >= SWEEP_SINGLE_FAILURES_PER_HOST) {
					await this.markSweepHost(host, 'error');
					return;
				}
			}
			return;
		}

		const size = route === 'misskey-api' ? MISSKEY_BULK_SIZE : MASTODON_BULK_SIZE;
		for (let i = 0, sent = 0; i < items.length; i += size, sent++) {
			if (sent >= SWEEP_MAX_REQUESTS_PER_HOST || Date.now() > deadline || budget.requests <= 0) {
				run.truncated = true;
				return;
			}
			const chunk = items.slice(i, i + size);
			budget.requests--;
			run.requests.bulk++;

			let res: OriginResponse;
			try {
				res = route === 'misskey-api'
					? await this.request(host, `https://${host}/api/notes/show-partial-bulk`, { noteIds: chunk.map(x => x.target.remoteId) })
					: await this.request(host, `https://${host}/api/v1/statuses?${new URLSearchParams(chunk.map(x => ['id[]', x.target.remoteId])).toString()}`);
			} catch (err) {
				run.requests.failed++;
				this.logger.warn(`sweep request to ${host} failed: ${err instanceof Error ? err.message : String(err)}`);
				await this.markSweepHost(host, 'error');
				return;
			}

			if (res.status !== 200) {
				run.requests.failed++;
				const code = errorCodeOf(res.json);
				if (res.status === 404 || res.status === 405 || code === 'NO_SUCH_ENDPOINT') {
					// まとめ取得の無い相手（古い Misskey・Mastodon 4.3 より前など）
					await this.markSweepHost(host, 'noBulk');
				} else if (res.status === 401 || res.status === 403 || code === 'CREDENTIAL_REQUIRED' || code === 'CONTENT_RESTRICTED_BY_SERVER') {
					this.markHostRestricted(host);
					await this.markSweepHost(host, 'restricted');
				} else if (res.status === 429) {
					await this.markSweepHost(host, 'rateLimited');
				} else {
					await this.markSweepHost(host, 'error');
				}
				return;
			}

			const parsed = route === 'misskey-api'
				? parseMisskeyBulkStats(res.json, host, this.selfHost)
				: parseMastodonBulkStats(res.json, host, this.selfHost);
			if (parsed == null) {
				run.requests.failed++;
				await this.markSweepHost(host, 'error');
				return;
			}
			// 1 件も答えない（未ログインには見せない設定など）。しばらく頼まない
			if (parsed.size === 0 && chunk.length >= 3) {
				await this.markSweepHost(host, 'restricted');
				return;
			}

			try {
				await this.saveSweepResults(chunk, parsed, run);
			} catch (err) {
				// 取得中に投稿が消された（外部キー違反）など。この塊は段階を進めずに次の回へ回し、残りは続ける
				this.logger.warn(`failed to save sweep results of ${host}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}

	private async saveSweepResults(chunk: SweepCandidate[], parsed: Map<string, OriginBulkStats>, run: NoteOriginSweepRun): Promise<void> {
		const now = new Date();
		// 取りに行っている間に消された投稿は、行を作れない（外部キー違反で塊ごと落ちる）ので先に外す
		const alive = new Set((await this.notesRepository.find({ select: { id: true }, where: { id: In(chunk.map(x => x.note.id)) } })).map(x => x.id));
		const found: { item: SweepCandidate; stats: OriginBulkStats }[] = [];
		const missing: SweepCandidate[] = [];
		for (const item of chunk) {
			if (!alive.has(item.note.id)) continue;
			const stats = parsed.get(item.target.remoteId);
			if (stats != null) found.push({ item, stats }); else missing.push(item);
		}
		run.checked += found.length + missing.length;
		run.found += found.length;
		run.missing += missing.length;

		// Misskey のまとめ取得はリノートの数を答えないので、その列は書かない（前に取れていた数を残す）
		const withRenotes = found.filter(x => x.stats.renoteCount != null);
		const withoutRenotes = found.filter(x => x.stats.renoteCount == null);
		const base = (x: { item: SweepCandidate; stats: OriginBulkStats }) => ({
			noteId: x.item.note.id,
			route: x.item.target.route,
			status: 'ok' as const,
			statusDetail: null,
			fetchedAt: now,
			reactionCount: x.stats.reactionCount,
			reactions: x.stats.reactions,
			reactionEmojis: x.stats.reactionEmojis,
			sweepStage: x.item.stage,
		});
		if (withRenotes.length > 0) {
			await this.noteOriginEngagementsRepository.upsert(withRenotes.map(x => ({ ...base(x), renoteCount: x.stats.renoteCount })), ['noteId']);
		}
		if (withoutRenotes.length > 0) {
			await this.noteOriginEngagementsRepository.upsert(withoutRenotes.map(base), ['noteId']);
		}

		// 答えに無かった投稿（消された・見せない設定など）。開いたときに 1 件で確かめ直せるよう、失敗として残す
		if (missing.length > 0) {
			await this.noteOriginEngagementsRepository.upsert(missing.map(item => ({
				noteId: item.note.id,
				route: item.target.route,
				status: 'error' as const,
				statusDetail: 'not in the bulk response',
				fetchedAt: now,
				sweepStage: item.stage,
			})), ['noteId']);
		}

		if (found.length > 0) {
			await this.db.query(`
				UPDATE "note" AS n SET "originCounts" = v."counts"::jsonb
				FROM (SELECT unnest($1::varchar[]) AS "id", unnest($2::text[]) AS "counts") v
				WHERE n."id" = v."id"
			`, [
				found.map(x => x.item.note.id),
				found.map(x => JSON.stringify({
					reactions: x.stats.reactions,
					reactionEmojis: x.stats.reactionEmojis,
					renoteCount: x.stats.renoteCount ?? x.item.prev?.originRenoteCount ?? 0,
				})),
			]);

			for (const { item, stats } of found) {
				run.credited += await this.creditRanking(item.note, stats.reactionCount, item.prev?.rankingCredit ?? 0, item.prev?.fetchedAt ?? null);
			}
		}
	}

	/** 問い合わせずに済ませた投稿の、段階だけ進める */
	private async saveSweepStages(items: SweepCandidate[]): Promise<void> {
		await this.db.query(`
			UPDATE "note_origin_engagement" AS e SET "sweepStage" = GREATEST(e."sweepStage", v."stage")
			FROM (SELECT unnest($1::varchar[]) AS "noteId", unnest($2::smallint[]) AS "stage") v
			WHERE e."noteId" = v."noteId"
		`, [items.map(x => x.note.id), items.map(x => x.stage)]);
	}

	//#endregion

	//#region 一覧

	private listLockKey(noteId: string): string {
		return `lock:noteOriginEngagementList:${noteId}`;
	}

	/** 取れたら鍵の持ち主を示す値を返す */
	private async acquireListLock(noteId: string): Promise<string | null> {
		const token = randomUUID();
		const result = await this.redisClient.set(this.listLockKey(noteId), token, 'PX', LIST_LOCK_TTL, 'NX');
		return result === 'OK' ? token : null;
	}

	/**
	 * 鍵がまだ自分のものか確かめる。時間切れで消えていて、ほかの取得も始まっていなければ取り直す。
	 */
	private async holdListLock(noteId: string, token: string): Promise<boolean> {
		const current = await this.redisClient.get(this.listLockKey(noteId));
		if (current === token) return true;
		if (current != null) return false;
		return await this.redisClient.set(this.listLockKey(noteId), token, 'PX', LIST_LOCK_TTL, 'NX') === 'OK';
	}

	/** 自分の鍵のときだけ消す（時間切れの後に別の取得が取った鍵は消さない） */
	private async releaseListLock(noteId: string, token: string): Promise<void> {
		await this.redisClient.eval(RELEASE_LOCK_SCRIPT, 1, this.listLockKey(noteId), token);
	}

	/**
	 * 行に「取得中」と書いてあっても、プロセスが途中で落ちていれば誰も取っていない。鍵が残っているかで見分ける。
	 */
	private async effectiveListStatus(row: MiNoteOriginEngagement): Promise<NoteOriginEngagementListStatus> {
		if (row.listStatus !== 'syncing') return row.listStatus;
		const locked = await this.redisClient.exists(this.listLockKey(row.noteId));
		return locked ? 'syncing' : 'error';
	}

	private async syncLists(note: MiNote, target: OriginTarget, token: string, opts: { hasEmojiReactions: boolean }): Promise<void> {
		const deadline = Date.now() + LIST_TIME_BUDGET;
		this.activeListSyncs++;

		try {
			const fetched = target.route === 'misskey-api'
				? await this.fetchMisskeyLists(target, deadline)
				: await this.fetchMastodonLists(target, deadline, opts.hasEmojiReactions);

			// このサーバーの人の反応は、このサーバーが正（発信元の言い分では持たない）。連合を止めている相手の人も持たない
			const reactions = this.dedupe(fetched.reactions.filter(x => this.isAllowedActorHost(x.host)), x => actorKey(x));
			const renotes = this.dedupe(fetched.renotes.filter(x => this.isAllowedActorHost(x.host)), x => x.remoteUri ?? `acct:${actorKey(x)}`);

			const { userIds, pendingCount } = await this.resolveActors([...reactions, ...renotes], target.host, deadline);

			// 連合で届いているものは、そちらが正。参考の行としては持たない。
			const knownReactionUserIds = new Set((await this.noteReactionsRepository.find({
				where: { noteId: note.id },
				select: { userId: true },
			})).map(x => x.userId));

			const knownRenotes = await this.notesRepository.find({
				where: { renoteId: note.id },
				select: { userId: true, uri: true },
			});
			const knownRenoteUserIds = new Set(knownRenotes.map(x => x.userId));
			const knownRenoteUris = new Set(knownRenotes.map(x => x.uri).filter((x): x is string => x != null));

			const now = new Date();

			// ID は日時から振る（連合で届いた分と混ぜて新しい順に並べるため）。
			// 日時を答えないサーバーの分は、投稿の日時の直後に置いて一覧の下側に並べる。
			// 発信元は新しい順に返すので、古い方から振って順番を保つ。
			const noteTime = this.idService.parse(note.id).date.getTime();
			let undatedSeq = 0;
			const idFor = (date: Date | null) => this.idService.gen(date?.getTime() ?? (noteTime + (++undatedSeq)));

			// 前回もあった行は同じ ID を使い回す（取り直しの前後でページをめくっても、同じ行が 2 度出ないように）
			const prevReactionIds = new Map((await this.noteOriginReactionsRepository.find({
				where: { noteId: note.id },
				select: { id: true, remoteKey: true },
			})).map(x => [x.remoteKey, x.id]));
			const prevRenoteIds = new Map((await this.noteOriginRenotesRepository.find({
				where: { noteId: note.id },
				select: { id: true, remoteKey: true },
			})).map(x => [x.remoteKey, x.id]));

			const reactionRows: MiNoteOriginReaction[] = [];
			for (const item of [...reactions].reverse()) {
				const userId = userIds.get(actorKey(item)) ?? null;
				if (userId != null && knownReactionUserIds.has(userId)) continue;
				reactionRows.push({
					id: prevReactionIds.get(actorKey(item)) ?? idFor(item.reactedAt),
					noteId: note.id,
					userId,
					username: item.username,
					host: item.host,
					remoteKey: actorKey(item),
					remoteId: item.remoteId,
					reaction: item.reaction,
					route: target.route,
					reactedAt: item.reactedAt,
					fetchedAt: now,
				});
			}

			undatedSeq = 0;
			const renoteRows: MiNoteOriginRenote[] = [];
			for (const item of [...renotes].reverse()) {
				const userId = userIds.get(actorKey(item)) ?? null;
				if (item.remoteUri != null && knownRenoteUris.has(item.remoteUri)) continue;
				if (userId != null && knownRenoteUserIds.has(userId)) continue;
				const remoteKey = item.remoteUri ?? `acct:${actorKey(item)}`;
				renoteRows.push({
					id: prevRenoteIds.get(remoteKey) ?? idFor(item.renotedAt),
					noteId: note.id,
					userId,
					username: item.username,
					host: item.host,
					remoteKey,
					remoteUri: item.remoteUri,
					isQuote: item.isQuote,
					route: target.route,
					renotedAt: item.renotedAt,
					fetchedAt: now,
				});
			}

			// 時間がかかりすぎて鍵が切れ、別の取得が始まっていたら、そちらに任せて書かない
			if (!await this.holdListLock(note.id, token)) {
				this.logger.info(`lost the list lock of ${note.uri}; leaving it to the newer sync`);
				return;
			}

			// 発信元で取り消されたものが残らないよう、毎回入れ替える
			await this.db.transaction(async manager => {
				await manager.delete(this.noteOriginReactionsRepository.target, { noteId: note.id });
				await manager.delete(this.noteOriginRenotesRepository.target, { noteId: note.id });
				// 万一ほかの取得と重なっても、同じ人・同じリノートは 1 行にする
				for (let i = 0; i < reactionRows.length; i += 500) {
					await manager.createQueryBuilder().insert().into(this.noteOriginReactionsRepository.target).values(reactionRows.slice(i, i + 500)).orIgnore().execute();
				}
				for (let i = 0; i < renoteRows.length; i += 500) {
					await manager.createQueryBuilder().insert().into(this.noteOriginRenotesRepository.target).values(renoteRows.slice(i, i + 500)).orIgnore().execute();
				}
			});

			await this.noteOriginEngagementsRepository.update({ noteId: note.id }, {
				listStatus: 'done',
				listSyncedAt: now,
				reactionListComplete: fetched.reactionComplete,
				renoteListComplete: fetched.renoteComplete,
				unresolvedUserCount: pendingCount,
			});
		} catch (err) {
			this.logger.warn(`failed to sync lists of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
			if (err instanceof OriginRestrictedError) this.markHostRestricted(target.host);
			if (!await this.holdListLock(note.id, token).catch(() => false)) return;
			// 投稿が消えていると更新先が無いが、それは構わない
			await this.noteOriginEngagementsRepository.update({ noteId: note.id }, {
				listStatus: 'error',
				// 失敗した時刻も残す（すぐに何度も取りに行かないため）。前に取れていた一覧はそのまま残る
				listSyncedAt: new Date(),
				statusDetail: `list: ${(err instanceof Error ? err.message : String(err)).slice(0, 480)}`,
			}).catch(() => {});
		} finally {
			this.activeListSyncs--;
			await this.releaseListLock(note.id, token).catch(() => {});
		}
	}

	private dedupe<T>(items: T[], keyOf: (item: T) => string): T[] {
		const seen = new Set<string>();
		const result: T[] = [];
		for (const item of items) {
			const key = keyOf(item);
			if (seen.has(key)) continue;
			seen.add(key);
			result.push(item);
		}
		return result;
	}

	private isAllowedActorHost(host: string): boolean {
		return host !== this.selfHost && this.utilityService.isFederationAllowedHost(host);
	}

	private async fetchMisskeyLists(target: OriginTarget, deadline: number): Promise<{ reactions: OriginReactionItem[]; renotes: OriginRenoteItem[]; reactionComplete: boolean; renoteComplete: boolean }> {
		const host = target.host;

		const paginate = async <T>(endpoint: string, maxPages: number, parse: (json: unknown) => { items: T[]; rawCount: number; lastId: string | null } | null): Promise<{ items: T[]; complete: boolean }> => {
			const items: T[] = [];
			let untilId: string | null = null;

			for (let page = 0; page < maxPages; page++) {
				if (Date.now() > deadline) return { items, complete: false };

				const res = await this.request(host, `https://${host}/api/${endpoint}`, {
					noteId: target.remoteId,
					limit: MISSKEY_PAGE_SIZE,
					...(untilId != null ? { untilId } : {}),
				});
				if (res.status !== 200) {
					const code = errorCodeOf(res.json);
					const message = `${endpoint}: http ${res.status}${code ? ` ${code}` : ''}`;
					if (res.status === 401 || res.status === 403 || code === 'CONTENT_RESTRICTED_BY_SERVER' || code === 'CREDENTIAL_REQUIRED') {
						throw new OriginRestrictedError(message);
					}
					throw new Error(message);
				}

				const parsed = parse(res.json);
				if (parsed == null) throw new Error(`${endpoint}: unexpected response`);

				items.push(...parsed.items);
				// 空のページが返るまでめくる（相手が 1 ページの件数を減らしていても、取り切ったと思い込まないため）
				if (parsed.rawCount === 0) return { items, complete: true };
				// ページ送りが進まない（untilId を見ない実装）なら、それ以上は取れない
				if (parsed.lastId == null || parsed.lastId === untilId) {
					return { items, complete: parsed.rawCount < MISSKEY_PAGE_SIZE };
				}
				untilId = parsed.lastId;
			}

			return { items, complete: false };
		};

		const reactions = await paginate('notes/reactions', MAX_REACTION_PAGES, json => parseMisskeyReactionPage(json, host, this.selfHost));
		const renotes = await paginate('notes/renotes', MAX_RENOTE_PAGES, json => parseMisskeyRenotePage(json, host));

		return {
			reactions: reactions.items,
			renotes: renotes.items,
			reactionComplete: reactions.complete,
			renoteComplete: renotes.complete,
		};
	}

	private async fetchMastodonLists(target: OriginTarget, deadline: number, hasEmojiReactions: boolean): Promise<{ reactions: OriginReactionItem[]; renotes: OriginRenoteItem[]; reactionComplete: boolean; renoteComplete: boolean }> {
		const host = target.host;

		const paginate = async <T>(kind: 'favourited_by' | 'reblogged_by' | 'emoji_reactioned_by', maxPages: number, parse: (json: unknown) => { items: T[]; rawCount: number } | null): Promise<{ items: T[]; complete: boolean }> => {
			const items: T[] = [];
			let url: string | null = `https://${host}/api/v1/statuses/${target.remoteId}/${kind}?limit=${MASTODON_PAGE_SIZE}`;

			for (let page = 0; page < maxPages && url != null; page++) {
				if (Date.now() > deadline) return { items, complete: false };

				const res: OriginResponse = await this.request(host, url);
				if (res.status === 401 || res.status === 403) throw new OriginRestrictedError(`${kind}: http ${res.status}`);
				if (res.status !== 200) throw new Error(`${kind}: http ${res.status}`);

				const parsed = parse(res.json);
				if (parsed == null) throw new Error(`${kind}: unexpected response`);

				items.push(...parsed.items);
				url = parsed.rawCount === 0 ? null : parseNextLink(res.link, host);
			}

			return { items, complete: url == null };
		};

		// fedibird・kmyblue の絵文字リアクション。同じ人がお気に入りもしていたら、絵文字の方を残す（先に並べる）
		const emojiReactions = hasEmojiReactions
			? await paginate('emoji_reactioned_by', MAX_REACTION_PAGES, json => parseMastodonEmojiReactionPage(json, host, this.selfHost))
			: { items: [], complete: true };
		const favourites = await paginate('favourited_by', MAX_REACTION_PAGES, json => parseMastodonAccountPage(json, host));
		const reblogs = await paginate('reblogged_by', MAX_RENOTE_PAGES, json => parseMastodonAccountPage(json, host));

		return {
			// Mastodon のお気に入りは、連合で届くときと同じく ❤ として扱う
			reactions: [
				...emojiReactions.items,
				...favourites.items.map(x => ({ ...x, remoteId: null, reaction: '❤', reactedAt: null })),
			],
			// 誰がブーストしたかしか分からない（ブーストそのものの URI も日時も答えてくれない）
			renotes: reblogs.items.map(x => ({ ...x, remoteUri: null, isQuote: false, renotedAt: null })),
			reactionComplete: emojiReactions.complete && favourites.complete,
			renoteComplete: reblogs.complete,
		};
	}

	//#endregion

	//#region 人

	/**
	 * 一覧に出てきた人を、このサーバーのユーザーに結び付ける。
	 * まず DB を見て、居なければ相手サーバーから取ってきて登録する（1 回の取得で登録する人数には上限がある）。
	 */
	private async resolveActors(actors: OriginActor[], originHost: string, deadline: number): Promise<{ userIds: Map<string, string>; pendingCount: number }> {
		const unique = this.dedupe(actors, x => actorKey(x));
		const userIds = new Map<string, string>();

		const byHost = new Map<string, OriginActor[]>();
		for (const actor of unique) {
			const list = byHost.get(actor.host);
			if (list != null) list.push(actor); else byHost.set(actor.host, [actor]);
		}

		for (const [host, list] of byHost) {
			const names = list.map(x => x.username.toLowerCase());
			for (let i = 0; i < names.length; i += 1000) {
				const found = await this.usersRepository.find({
					where: { host, usernameLower: In(names.slice(i, i + 1000)) },
					select: { id: true, usernameLower: true },
				});
				for (const user of found) userIds.set(`${user.usernameLower}@${host}`, user.id);
			}
		}

		// 前に登録できなかった人（消えた人・存在しない人など）は、しばらく試さない
		const missing = unique.filter(x => !userIds.has(actorKey(x)));
		const unresolvable = await this.loadUnresolvable(missing);
		const candidates = missing.filter(x => !unresolvable.has(actorKey(x)));
		const queue = candidates.slice(0, MAX_NEW_USERS_PER_SYNC);
		const attempted = new Set<string>();

		const worker = async () => {
			for (;;) {
				const actor = queue.shift();
				if (actor == null || Date.now() > deadline) return;
				// 同じ発信元から頼まれて登録する人数には、1 時間あたりの上限がある
				if (!await this.takeNewUserBudget(originHost)) {
					queue.length = 0;
					return;
				}
				const key = actorKey(actor);
				attempted.add(key);
				const userId = await this.resolveNewActor(actor).catch(err => {
					this.logger.debug(`failed to resolve ${key}: ${err instanceof Error ? err.message : String(err)}`);
					return null;
				});
				if (userId != null) {
					userIds.set(key, userId);
				} else {
					await this.markUnresolvable(key);
				}
			}
		};
		await Promise.all(Array.from({ length: USER_RESOLVE_CONCURRENCY }, () => worker()));

		return {
			userIds,
			// 次の取得で登録できるかもしれない人（上限や時間切れで、まだ試していない人）
			pendingCount: candidates.filter(x => !attempted.has(actorKey(x))).length,
		};
	}

	private unresolvableKey(key: string): string {
		return `noteOriginEngagement:unresolvable:${key}`;
	}

	private async loadUnresolvable(actors: OriginActor[]): Promise<Set<string>> {
		const result = new Set<string>();
		const keys = actors.map(x => actorKey(x));
		for (let i = 0; i < keys.length; i += 500) {
			const chunk = keys.slice(i, i + 500);
			const values = await this.redisClient.mget(chunk.map(x => this.unresolvableKey(x)));
			values.forEach((value, j) => {
				if (value != null) result.add(chunk[j]);
			});
		}
		return result;
	}

	private async markUnresolvable(key: string): Promise<void> {
		await this.redisClient.set(this.unresolvableKey(key), '1', 'EX', UNRESOLVABLE_TTL_SEC).catch(() => {});
	}

	private async takeNewUserBudget(originHost: string): Promise<boolean> {
		return await this.takeHourlyBudget(`newUsers:${originHost}`, MAX_NEW_USERS_PER_ORIGIN_HOUR);
	}

	/** 一覧の取得を始めてよいか（開いた人ごと・発信元ごとに、1 時間あたりの回数を数える） */
	private async takeListSyncBudget(requesterId: string | null, originHost: string): Promise<boolean> {
		if (requesterId != null && !await this.takeHourlyBudget(`listSyncs:user:${requesterId}`, MAX_LIST_SYNCS_PER_USER_HOUR)) return false;
		return await this.takeHourlyBudget(`listSyncs:origin:${originHost}`, MAX_LIST_SYNCS_PER_ORIGIN_HOUR);
	}

	private async takeHourlyBudget(name: string, max: number): Promise<boolean> {
		const key = `noteOriginEngagement:${name}:${Math.floor(Date.now() / (1000 * 60 * 60))}`;
		const count = await this.redisClient.incr(key);
		if (count === 1) await this.redisClient.expire(key, 60 * 60 * 2);
		return count <= max;
	}

	private async resolveNewActor(actor: OriginActor): Promise<string | null> {
		// 同じサーバーの人を続けて取るときは、相手に間隔を空けて頼む
		return await this.enqueue(actor.host, async () => {
			let uri = actor.actorUri;

			if (uri == null) {
				const finger = await this.webfingerService.webfinger(actorKey(actor));
				const self = finger.links.find(link => link.rel != null && link.rel.toLowerCase() === 'self');
				uri = self?.href ?? null;
			}

			if (uri == null || this.utilityService.isUriLocal(uri) || !this.utilityService.isFederationAllowedUri(uri)) return null;

			const user = await this.apPersonService.resolvePerson(uri, undefined, { skipFeatured: true });
			return user.host == null ? null : user.id;
		});
	}

	//#endregion

	//#region 通信

	private get selfHost(): string {
		return normalizeOriginHost(this.config.host);
	}

	/**
	 * 同じサーバーへの頼みごとは 1 つずつ、間隔を空けて出す。
	 */
	private enqueue<T>(host: string, fn: () => Promise<T>): Promise<T> {
		const waiting = this.hostQueueSizes.get(host) ?? 0;
		if (waiting >= MAX_HOST_QUEUE) return Promise.reject(new Error('too many requests waiting for this host'));
		this.hostQueueSizes.set(host, waiting + 1);
		const leave = () => {
			const left = (this.hostQueueSizes.get(host) ?? 1) - 1;
			if (left <= 0) this.hostQueueSizes.delete(host); else this.hostQueueSizes.set(host, left);
		};

		const prev = this.hostChains.get(host) ?? Promise.resolve();
		const run = prev.then(fn, fn);
		run.then(leave, leave);
		const tail = run.then(() => sleep(REQUEST_GAP), () => sleep(REQUEST_GAP));
		this.hostChains.set(host, tail);
		void tail.then(() => {
			if (this.hostChains.get(host) === tail) this.hostChains.delete(host);
		});
		return run;
	}

	/**
	 * 発信元の公開 API を叩く。body があれば POST（Misskey）、無ければ GET（Mastodon）。
	 */
	private request(host: string, url: string, body?: Record<string, unknown>): Promise<OriginResponse> {
		return this.enqueue(host, async () => {
			const res = await this.httpRequestService.send(url, {
				method: body != null ? 'POST' : 'GET',
				body: body != null ? JSON.stringify(body) : undefined,
				headers: {
					'Accept': 'application/json',
					...(body != null ? { 'Content-Type': 'application/json' } : {}),
				},
				timeout: REQUEST_TIMEOUT,
				size: 1024 * 1024 * 8,
				// 飛ばされた先へ頼みごとを送り直さない（リダイレクトは失敗として扱う）
				redirect: 'manual',
			}, {
				throwErrorWhenResponseNotOk: false,
			});

			if (res.status >= 300 && res.status < 400) {
				return { status: res.status, json: null, link: null };
			}
			if (new URL(res.url).host.toLowerCase() !== host.toLowerCase()) {
				throw new Error('redirected to another host');
			}

			const json = await res.json().catch(() => null) as unknown;
			return { status: res.status, json, link: res.headers.get('link') };
		});
	}

	//#endregion

	private emptyView(state: NoteOriginEngagementState): NoteOriginEngagementView {
		return {
			state,
			detail: null,
			route: null,
			fetchedAt: null,
			reactionCount: null,
			renoteCount: null,
			reactions: {},
			reactionEmojis: {},
			list: { status: 'none', syncedAt: null, reactionComplete: false, renoteComplete: false, unresolvedUserCount: 0 },
		};
	}

	private toView(row: MiNoteOriginEngagement, listStatus: NoteOriginEngagementListStatus): NoteOriginEngagementView {
		return {
			state: row.status,
			detail: row.statusDetail,
			route: row.route,
			fetchedAt: row.fetchedAt,
			reactionCount: row.reactionCount,
			renoteCount: row.renoteCount,
			reactions: row.reactions,
			reactionEmojis: row.reactionEmojis,
			list: {
				status: listStatus,
				syncedAt: row.listSyncedAt,
				reactionComplete: row.reactionListComplete,
				renoteComplete: row.renoteListComplete,
				unresolvedUserCount: row.unresolvedUserCount,
			},
		};
	}
}
