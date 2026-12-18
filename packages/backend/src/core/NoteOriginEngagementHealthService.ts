/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DataSource } from 'typeorm';
import type { MiMeta } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';
import { IdService } from '@/core/IdService.js';
import { UtilityService } from '@/core/UtilityService.js';
import { FeaturedService } from '@/core/FeaturedService.js';
import { NoteOriginEngagementService, NOTE_ORIGIN_MAX_LISTED_REACTIONS, noteOriginListSweepMaxAge } from '@/core/NoteOriginEngagementService.js';
import { NoteOriginActorService, noteOriginActorFailureReasons, type NoteOriginActorFailureReason, type NoteOriginActorHostPauseReason } from '@/core/NoteOriginActorService.js';
import { NoteOriginEngagementMetricsService } from '@/core/NoteOriginEngagementMetricsService.js';
import { isOriginHostIgnored, mergeReactionCounts, normalizeOriginHost } from '@/misc/note-origin-counts.js';
import type { NoteOriginCounts } from '@/models/Note.js';
import { pureRenoteSql } from '@/misc/is-renote.js';
import type { NoteOriginEngagementListStatus } from '@/models/NoteOriginEngagement.js';

/**
 * 見つけた問題の種類。
 * - disabled / sweepDisabled / listSweepOff / registrationOff: 設定で止めている（知らせるだけ）
 * - sweepNotRunning: 裏の定期取得が動いていない
 * - sweepTruncated: 定期取得が、頼みごとの上限・時間切れで取りきれない回が続いている
 * - statsBehind: こちらに反応が届いている投稿なのに、発信元の数をまだ取れていないものが多い
 * - requestFailures: 発信元への頼みごとの失敗が多い
 * - listsWaiting: 誰が反応したかの一覧を、まだ取れていない投稿が多い
 * - listErrors: 一覧の取得に失敗している投稿が多い
 * - popularListedLow: 人気の投稿で、表示している数のわりに、一覧に出せる人が少ない
 * - registrationFailing: 知らない人の登録の失敗が多い
 * - registrationCapReached: 新しく登録する人数が 1 日の上限に届いている（登録を待つ人が残っている）
 * - registrationBacklog: 登録を待つ人が、上限の 1 週間分より多い（今の上限では追いつかない）
 */
export const noteOriginHealthIssueCodes = [
	'disabled',
	'sweepDisabled',
	'sweepNotRunning',
	'sweepTruncated',
	'statsBehind',
	'requestFailures',
	'listSweepOff',
	'listsWaiting',
	'listErrors',
	'popularListedLow',
	'onDemandDeclined',
	'registrationOff',
	'registrationFailing',
	'registrationCapReached',
	'registrationBacklog',
] as const;
export type NoteOriginHealthIssueCode = typeof noteOriginHealthIssueCodes[number];

export const noteOriginHealthSeverities = ['ok', 'info', 'warn', 'error'] as const;
export type NoteOriginHealthSeverity = typeof noteOriginHealthSeverities[number];

export type NoteOriginHealthIssue = {
	code: NoteOriginHealthIssueCode;
	severity: Exclude<NoteOriginHealthSeverity, 'ok'>;
	/** 判定に使った値と、その境目（無いものは null） */
	value: number | null;
	threshold: number | null;
};

export type NoteOriginHealth = {
	generatedAt: string;
	/** いちばん重い問題の重さ（問題が無ければ ok） */
	severity: NoteOriginHealthSeverity;
	issues: NoteOriginHealthIssue[];
	settings: {
		enabled: boolean;
		sweepEnabled: boolean;
		federationEnabled: boolean;
		listThreshold: number;
		dailyNewUsers: number;
		listRetentionDays: number;
		rankingWeight: number;
		ignoredHostCount: number;
	};
	/** 裏の定期取得（30 分ごと） */
	sweep: {
		lastStartedAt: string | null;
		lastFinishedAt: string | null;
		minutesSinceLastRun: number | null;
		lastDurationSec: number | null;
		runs24h: number;
		truncatedRuns24h: number;
		listTruncatedRuns24h: number;
		/** 発信元への頼みごと（数・一覧。開いたときの分も含む）と、そのうち失敗した数 */
		requests24h: number;
		failedRequests24h: number;
		/** しばらく定期取得から外している相手の数 */
		skippedHostCount: number;
	};
	/** 発信元の数の取得（投稿から 2〜48 時間で、こちらに反応が届いている他サーバーの投稿） */
	stats: {
		eligible: number;
		fetched: number;
		ok: number;
		/** fetched / eligible（対象が無ければ null） */
		coverage: number | null;
	};
	/** 誰が反応したかの一覧（投稿から 2 時間〜7 日で、発信元の反応がしきい値以上の投稿） */
	lists: {
		threshold: number;
		targets: number;
		done: number;
		waiting: number;
		error: number;
		/** 直近 7 日の投稿の、発信元から取った行と、そのうち人を結び付けられた行 */
		reactionRows: number;
		reactionRowsLinked: number;
		renoteRows: number;
		renoteRowsLinked: number;
		synced24h: number;
		failed24h: number;
		rows24h: number;
	};
	/** 一覧に出てきた人の登録 */
	people: {
		/** まだ登録できていない人（直近 7 日の投稿の一覧に出てきた人。同じ人は 1 人と数える） */
		pendingActors: number;
		dailyCap: number;
		attempts24h: number;
		registered24h: number;
		failed24h: number;
		/** もう登録されていた人を、後から結び付けた行の数 */
		linkedRows24h: number;
		failures24h: Record<NoteOriginActorFailureReason, number>;
		/** 登録の失敗が多い相手（直近 24 時間、多い順） */
		failingHosts: { host: string; reason: string; count: number }[];
		/** しばらく人を取りに行かない相手 */
		pausedHosts: { host: string; reason: NoteOriginActorHostPauseReason; until: string }[];
	};
	/** はなみTL の人気の上位にいる他サーバーの投稿で、表示している数のうち、一覧に出せる人の割合 */
	popular: {
		checked: number;
		displayedReactions: number;
		listedUsers: number;
		/** listedUsers / displayedReactions（投稿ごとに、一覧で持つ上限までで数える。対象が無ければ null） */
		ratio: number | null;
		/** 一覧をまだ取っていない投稿の数 */
		withoutList: number;
		/** 差の大きい投稿（多い順） */
		worst: { noteId: string; host: string; displayed: number; listed: number; unlinked: number; listStatus: NoteOriginEngagementListStatus | null }[];
	};
	/**
	 * 誰かが投稿を開いた・カーソルを乗せたときの取得を、見送った回数（直近 24 時間）。
	 * 見送っても表示は壊れない（このサーバーに届いている分と、前に取った分を出す）が、その間は発信元の分が増えない
	 */
	onDemand: {
		/** 一覧: 同時に進める数の上限に届いていた */
		listDeclinedBusy24h: number;
		/** 一覧: 人ごと・発信元ごとの、1 時間あたりの回数の上限に届いていた */
		listDeclinedBudget24h: number;
		/** 数: 人ごと・発信元ごとの、1 時間あたりの回数の上限に届いていた */
		statsDeclinedBudget24h: number;
	};
	/** 直近 24 時間の、1 時間ごとの数（古い順） */
	hourly: {
		startedAt: string;
		originRequests: number;
		originFailed: number;
		listSynced: number;
		listFailed: number;
		listRows: number;
		linkedRows: number;
		resolveAttempted: number;
		resolveRegistered: number;
	}[];
};

const MINUTE = 1000 * 60;
const HOUR = MINUTE * 60;
const DAY = HOUR * 24;

const CACHE_KEY = 'noteOriginEngagement:health';
/** 続けて呼ばれても、集計は 30 秒に 1 回 */
const CACHE_TTL = 1000 * 30;

/** 定期取得は 30 分ごと。これだけ間が空いたら、動いていないとみなす */
const SWEEP_STALE_MINUTES = 90;
/** 直近 6 時間の定期取得のうち、取りきれなかった回がこの割合以上なら知らせる（4 回以上あるとき） */
const SWEEP_TRUNCATED_RATIO = 0.5;
/** 数の取得: 取れた割合がこれを下回ったら知らせる（対象が 50 件以上あるとき） */
const STATS_COVERAGE_WARN = 0.9;
const STATS_COVERAGE_ERROR = 0.5;
const STATS_MIN_AGE = HOUR * 2;
const STATS_MAX_AGE = HOUR * 48;
/** 発信元への頼みごと: 失敗の割合がこれを上回ったら知らせる（50 回以上あるとき） */
const REQUEST_FAILURE_RATIO = 0.3;
/** 開いた・乗せたときの取得を見送った回数が、24 時間でこの数以上なら知らせる（故障ではないので、知らせるだけ） */
const ON_DEMAND_DECLINED_NOTICE = 20;
/** 一覧: まだ取れていない・失敗している投稿の割合がこれを上回ったら知らせる（対象が 50 件以上あるとき） */
const LISTS_WAITING_RATIO = 0.3;
const LISTS_ERROR_RATIO = 0.3;
/** 人気の投稿: 一覧に出せる人の割合がこれを下回ったら知らせる（5 件以上あるとき） */
const POPULAR_RATIO_WARN = 0.5;
const POPULAR_RATIO_ERROR = 0.2;
/** 人気の順位の上からこの数を見て、その中の他サーバーの投稿を、この数まで調べる */
const POPULAR_POOL = 300;
const POPULAR_MAX_NOTES = 50;
/** 人の登録: 登録できた割合がこれを下回ったら知らせる（30 人以上試したとき） */
const REGISTRATION_SUCCESS_RATIO = 0.5;
/** 人の登録: 試した人数が上限のこの割合に届いていたら「上限に届いている」とみなす（裏の定期取得が使える分） */
const REGISTRATION_CAP_RATIO = 0.8;
/** 人の登録: 待っている人が、上限のこの日数分より多ければ知らせる（一覧に出てきた人を見るのは 7 日分） */
const REGISTRATION_BACKLOG_DAYS = 7;

const SEVERITY_ORDER: Record<NoteOriginHealthSeverity, number> = { ok: 0, info: 1, warn: 2, error: 3 };

function ratio(a: number, b: number): number | null {
	return b > 0 ? Math.round(a / b * 1000) / 1000 : null;
}

/**
 * 発信元から反応を取る機能が、ちゃんと動いているかをまとめる（管理 API admin/origin-engagement/health）。
 * DB を直接のぞかなくても、API だけで様子が分かるようにするためのもの。問題は条件で自動的に見つける。
 */
@Injectable()
export class NoteOriginEngagementHealthService {
	constructor(
		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.db)
		private db: DataSource,

		private idService: IdService,
		private utilityService: UtilityService,
		private featuredService: FeaturedService,
		private noteOriginEngagementService: NoteOriginEngagementService,
		private noteOriginActorService: NoteOriginActorService,
		private metricsService: NoteOriginEngagementMetricsService,
	) {
	}

	/** いま走っている集計（同じ設定での呼び出しは、これを待つ） */
	private computing: { key: string; promise: Promise<NoteOriginHealth> } | null = null;

	@bindThis
	public async get(): Promise<NoteOriginHealth> {
		const settings = this.currentSettings();
		const cached = await this.redisClient.get(CACHE_KEY).catch(() => null);
		if (cached != null) {
			try {
				const health = JSON.parse(cached) as NoteOriginHealth;
				// 設定を変えた直後は、覚えている集計を使わずに作り直す（見つかる問題が変わるため）
				if (JSON.stringify(health.settings) === JSON.stringify(settings)) return health;
			} catch {
				// 読めなければ作り直す
			}
		}

		// 覚えている集計が無い間に続けて呼ばれても（監視の定期実行と管理画面の読み直しが重なったときなど）、集計は 1 本だけ走らせる
		const key = JSON.stringify(settings);
		if (this.computing?.key === key) return await this.computing.promise;

		const promise = this.compute(settings).then(async health => {
			await this.redisClient.set(CACHE_KEY, JSON.stringify(health), 'PX', CACHE_TTL).catch(() => {});
			return health;
		}).finally(() => {
			if (this.computing?.promise === promise) this.computing = null;
		});
		this.computing = { key, promise };
		return await promise;
	}

	private currentSettings(): NoteOriginHealth['settings'] {
		return {
			enabled: this.meta.enableNoteOriginEngagement,
			sweepEnabled: this.meta.enableNoteOriginEngagementSweep,
			federationEnabled: this.meta.federation !== 'none',
			listThreshold: this.meta.noteOriginEngagementListThreshold,
			dailyNewUsers: this.meta.noteOriginEngagementDailyNewUsers,
			listRetentionDays: this.meta.noteOriginEngagementListRetentionDays,
			rankingWeight: this.meta.noteOriginEngagementRankingWeight,
			ignoredHostCount: this.meta.noteOriginEngagementIgnoredHosts.length,
		};
	}

	private async compute(settings: NoteOriginHealth['settings']): Promise<NoteOriginHealth> {
		const now = Date.now();

		const [runs, skippedHosts, totals, series, failingHosts, pausedHosts, pendingActors] = await Promise.all([
			this.noteOriginEngagementService.getSweepRuns(),
			this.noteOriginEngagementService.getSweepHostStates(),
			this.metricsService.readTotals(24),
			this.metricsService.readSeries(24),
			this.metricsService.readHosts(24, 10),
			this.noteOriginActorService.getPausedHosts(),
			this.noteOriginActorService.countPendingActors(),
		]);

		const last = runs[0] ?? null;
		const recentRuns = runs.filter(x => now - x.finishedAt.getTime() < DAY);
		const sweep: NoteOriginHealth['sweep'] = {
			lastStartedAt: last?.startedAt.toISOString() ?? null,
			lastFinishedAt: last?.finishedAt.toISOString() ?? null,
			minutesSinceLastRun: last != null ? Math.floor((now - last.finishedAt.getTime()) / MINUTE) : null,
			lastDurationSec: last != null ? Math.round((last.finishedAt.getTime() - last.startedAt.getTime()) / 1000) : null,
			runs24h: recentRuns.length,
			truncatedRuns24h: recentRuns.filter(x => x.truncated).length,
			listTruncatedRuns24h: recentRuns.filter(x => x.lists.truncated).length,
			requests24h: totals.originRequests,
			failedRequests24h: totals.originFailed,
			skippedHostCount: skippedHosts.length,
		};

		const [stats, lists, popular] = await Promise.all([
			this.computeStats(now, skippedHosts.filter(x => x.reason !== 'noBulk').map(x => x.host)),
			this.computeLists(now),
			this.computePopular(),
		]);

		const failures24h = Object.fromEntries(noteOriginActorFailureReasons.map(reason => [reason, 0])) as Record<NoteOriginActorFailureReason, number>;
		failures24h.gone = totals.resolveGone;
		failures24h.refused = totals.resolveRefused;
		failures24h.rateLimited = totals.resolveRateLimited;
		failures24h.temporary = totals.resolveTemporary;
		failures24h.invalid = totals.resolveInvalid;
		failures24h.noLookup = totals.resolveNoLookup;

		const people: NoteOriginHealth['people'] = {
			pendingActors,
			dailyCap: settings.dailyNewUsers,
			attempts24h: totals.resolveAttempted,
			registered24h: totals.resolveRegistered,
			failed24h: Object.values(failures24h).reduce((a, b) => a + b, 0),
			linkedRows24h: totals.linkedRows,
			failures24h,
			failingHosts,
			pausedHosts: pausedHosts.map(x => ({ host: x.host, reason: x.reason, until: x.until.toISOString() })),
		};

		const health: NoteOriginHealth = {
			generatedAt: new Date(now).toISOString(),
			severity: 'ok',
			issues: [],
			settings,
			sweep,
			stats,
			lists: {
				...lists,
				synced24h: totals.listSynced,
				failed24h: totals.listFailed,
				rows24h: totals.listRows,
			},
			people,
			popular,
			onDemand: {
				listDeclinedBusy24h: totals.listDeclinedBusy,
				listDeclinedBudget24h: totals.listDeclinedBudget,
				statsDeclinedBudget24h: totals.statsDeclinedBudget,
			},
			hourly: series.map(x => ({
				startedAt: x.startedAt.toISOString(),
				originRequests: x.totals.originRequests,
				originFailed: x.totals.originFailed,
				listSynced: x.totals.listSynced,
				listFailed: x.totals.listFailed,
				listRows: x.totals.listRows,
				linkedRows: x.totals.linkedRows,
				resolveAttempted: x.totals.resolveAttempted,
				resolveRegistered: x.totals.resolveRegistered,
			})),
		};

		health.issues = this.findIssues(health, runs.filter(x => now - x.finishedAt.getTime() < HOUR * 6).map(x => x.truncated));
		health.severity = health.issues.reduce<NoteOriginHealthSeverity>((worst, x) => SEVERITY_ORDER[x.severity] > SEVERITY_ORDER[worst] ? x.severity : worst, 'ok');
		return health;
	}

	/**
	 * 条件に当てはまる問題を挙げる。
	 */
	private findIssues(health: NoteOriginHealth, truncatedIn6h: boolean[]): NoteOriginHealthIssue[] {
		const { settings, sweep, stats, lists, people, popular, onDemand } = health;
		const issues: NoteOriginHealthIssue[] = [];
		const add = (code: NoteOriginHealthIssueCode, severity: NoteOriginHealthIssue['severity'], value: number | null = null, threshold: number | null = null) => {
			issues.push({ code, severity, value, threshold });
		};

		if (!settings.enabled || !settings.federationEnabled) {
			add('disabled', 'info');
			return issues;
		}

		if (!settings.sweepEnabled) {
			add('sweepDisabled', 'info');
		} else {
			if (sweep.minutesSinceLastRun == null) {
				// 記録が 1 つも無い（入れたばかりか、ジョブが 1 度も動いていない）
				add('sweepNotRunning', 'warn', null, SWEEP_STALE_MINUTES);
			} else if (sweep.minutesSinceLastRun > SWEEP_STALE_MINUTES) {
				add('sweepNotRunning', 'error', sweep.minutesSinceLastRun, SWEEP_STALE_MINUTES);
			}

			if (truncatedIn6h.length >= 4) {
				const truncated = truncatedIn6h.filter(x => x).length / truncatedIn6h.length;
				if (truncated >= SWEEP_TRUNCATED_RATIO) add('sweepTruncated', 'warn', Math.round(truncated * 1000) / 1000, SWEEP_TRUNCATED_RATIO);
			}

			if (stats.eligible >= 50 && stats.coverage != null && stats.coverage < STATS_COVERAGE_WARN) {
				add('statsBehind', stats.coverage < STATS_COVERAGE_ERROR ? 'error' : 'warn', stats.coverage, STATS_COVERAGE_WARN);
			}

			if (settings.listThreshold <= 0) {
				add('listSweepOff', 'info');
			} else if (lists.targets >= 50) {
				const waiting = lists.waiting / lists.targets;
				if (waiting > LISTS_WAITING_RATIO) add('listsWaiting', 'warn', Math.round(waiting * 1000) / 1000, LISTS_WAITING_RATIO);
				const failed = lists.error / lists.targets;
				if (failed > LISTS_ERROR_RATIO) add('listErrors', 'warn', Math.round(failed * 1000) / 1000, LISTS_ERROR_RATIO);
			}
		}

		if (sweep.requests24h >= 50) {
			const failed = sweep.failedRequests24h / sweep.requests24h;
			if (failed > REQUEST_FAILURE_RATIO) add('requestFailures', 'warn', Math.round(failed * 1000) / 1000, REQUEST_FAILURE_RATIO);
		}

		if (popular.checked >= 5 && popular.ratio != null && popular.ratio < POPULAR_RATIO_WARN) {
			// 裏で一覧を取らない・知らない人を登録しない設定にしているときは、低くて当たり前なので、知らせるだけにする
			const byDesign = !settings.sweepEnabled || settings.listThreshold <= 0 || settings.dailyNewUsers <= 0;
			add('popularListedLow', byDesign ? 'info' : popular.ratio < POPULAR_RATIO_ERROR ? 'error' : 'warn', popular.ratio, POPULAR_RATIO_WARN);
		}

		const declined = onDemand.listDeclinedBusy24h + onDemand.listDeclinedBudget24h + onDemand.statsDeclinedBudget24h;
		if (declined >= ON_DEMAND_DECLINED_NOTICE) add('onDemandDeclined', 'info', declined, ON_DEMAND_DECLINED_NOTICE);

		if (settings.dailyNewUsers <= 0) {
			add('registrationOff', 'info');
		} else {
			if (people.attempts24h >= 30) {
				const succeeded = people.registered24h / people.attempts24h;
				if (succeeded < REGISTRATION_SUCCESS_RATIO) add('registrationFailing', 'warn', Math.round(succeeded * 1000) / 1000, REGISTRATION_SUCCESS_RATIO);
			}
			if (people.pendingActors > 0 && people.attempts24h >= settings.dailyNewUsers * REGISTRATION_CAP_RATIO) {
				add('registrationCapReached', 'info', people.attempts24h, settings.dailyNewUsers);
			}
			if (people.pendingActors > settings.dailyNewUsers * REGISTRATION_BACKLOG_DAYS) {
				// 上限をどうするかの判断材料（1 度しか出てこない人が多いので、故障ではない）。知らせるだけにする
				add('registrationBacklog', 'info', people.pendingActors, settings.dailyNewUsers * REGISTRATION_BACKLOG_DAYS);
			}
		}

		return issues;
	}

	/**
	 * 数の取得の進み具合。裏の定期取得が必ず取りに行くはずの投稿（こちらに反応が届いているもの）のうち、取れた割合。
	 * 条件は、定期取得が投稿を選ぶとき（NoteOriginEngagementService.findSweepCandidates）と同じ。
	 */
	private async computeStats(now: number, skippedHosts: string[]): Promise<NoteOriginHealth['stats']> {
		const since = this.idService.gen(now - STATS_MAX_AGE);
		const until = this.idService.gen(now - STATS_MIN_AGE);
		const where = `
			n."id" > $1 AND n."id" < $2
			AND n."userHost" IS NOT NULL
			AND n."uri" IS NOT NULL
			AND n."visibility" IN ('public', 'home')
			AND n."localOnly" = FALSE
			AND n."replyId" IS NULL
			AND NOT (${pureRenoteSql('n')})
			AND (n."uri" ~ '^https://[^/?#]+/notes/[a-zA-Z0-9]{8,64}$' OR n."uri" ~ '^https://[^/?#]+/users/[^/?#]+/statuses/[0-9]{1,32}$')
			AND (n."reactions" <> '{}'::jsonb OR n."renoteCount" > 0)
		`;

		// 取りに行かない相手（信用しない・連合を止めている・凍結・しばらく外している）の投稿は、対象から外す
		const hosts: { host: string }[] = await this.db.query(`SELECT DISTINCT n."userHost" AS "host" FROM "note" n WHERE ${where}`, [since, until]);
		const suspended = new Set((await this.db.query('SELECT "host" FROM "instance" WHERE "suspensionState" <> \'none\'') as { host: string }[]).map(x => x.host));
		const skipped = new Set(skippedHosts.map(x => normalizeOriginHost(x)));
		const excluded = hosts.map(x => x.host).filter(host =>
			isOriginHostIgnored(this.meta.noteOriginEngagementIgnoredHosts, host)
			|| !this.utilityService.isFederationAllowedHost(host)
			|| suspended.has(host)
			|| skipped.has(normalizeOriginHost(host)));

		const rows: { eligible: number; fetched: number; ok: number }[] = await this.db.query(`
			SELECT COUNT(*)::int AS "eligible",
				COUNT(e."noteId")::int AS "fetched",
				(COUNT(*) FILTER (WHERE e."status" = 'ok'))::int AS "ok"
			FROM "note" n
			LEFT JOIN "note_origin_engagement" e ON e."noteId" = n."id"
			WHERE ${where} AND NOT (n."userHost" = ANY($3::varchar[]))
		`, [since, until, excluded]);

		const row = rows[0] ?? { eligible: 0, fetched: 0, ok: 0 };
		return { ...row, coverage: ratio(row.fetched, row.eligible) };
	}

	/**
	 * 誰が反応したかの一覧の進み具合。
	 */
	private async computeLists(now: number): Promise<Omit<NoteOriginHealth['lists'], 'synced24h' | 'failed24h' | 'rows24h'>> {
		// 裏で一覧を取る範囲（一覧を残す日数が短ければ、その日数まで）に合わせる
		const since = this.idService.gen(now - noteOriginListSweepMaxAge(this.meta.noteOriginEngagementListRetentionDays));
		// 裏で一覧を取らない設定のときも、目安として 10 件以上で数える
		const threshold = this.meta.noteOriginEngagementListThreshold > 0 ? this.meta.noteOriginEngagementListThreshold : 10;

		const [notes, reactionRows, renoteRows] = await Promise.all([
			this.db.query(`
				SELECT COUNT(*)::int AS "targets",
					(COUNT(*) FILTER (WHERE "listStatus" = 'done'))::int AS "done",
					(COUNT(*) FILTER (WHERE "listStatus" = 'error'))::int AS "error",
					(COUNT(*) FILTER (WHERE "listStatus" IN ('none', 'syncing')))::int AS "waiting"
				FROM "note_origin_engagement"
				WHERE "noteId" > $1 AND "noteId" < $2
					AND "status" = 'ok'
					AND COALESCE("reactionCount", 0) + COALESCE("renoteCount", 0) >= $3
			`, [since, this.idService.gen(now - STATS_MIN_AGE), threshold]) as Promise<{ targets: number; done: number; error: number; waiting: number }[]>,
			this.db.query('SELECT COUNT(*)::int AS "rows", COUNT("userId")::int AS "linked" FROM "note_origin_reaction" WHERE "noteId" > $1', [since]) as Promise<{ rows: number; linked: number }[]>,
			this.db.query('SELECT COUNT(*)::int AS "rows", COUNT("userId")::int AS "linked" FROM "note_origin_renote" WHERE "noteId" > $1', [since]) as Promise<{ rows: number; linked: number }[]>,
		]);

		return {
			threshold,
			targets: notes[0]?.targets ?? 0,
			done: notes[0]?.done ?? 0,
			waiting: notes[0]?.waiting ?? 0,
			error: notes[0]?.error ?? 0,
			reactionRows: reactionRows[0]?.rows ?? 0,
			reactionRowsLinked: reactionRows[0]?.linked ?? 0,
			renoteRows: renoteRows[0]?.rows ?? 0,
			renoteRowsLinked: renoteRows[0]?.linked ?? 0,
		};
	}

	/**
	 * はなみTL の人気の上位にいる他サーバーの投稿について、表示している数と、一覧に出せる人の数を比べる。
	 * 「数は多いのに、開いても人がほとんど出ない」を見つけるためのもの。
	 */
	private async computePopular(): Promise<NoteOriginHealth['popular']> {
		const empty: NoteOriginHealth['popular'] = { checked: 0, displayedReactions: 0, listedUsers: 0, ratio: null, withoutList: 0, worst: [] };
		if (!this.meta.enableNoteOriginEngagement) return empty;

		const ranking = await this.featuredService.getHanamiNotesRankingWithScores(POPULAR_POOL).catch(() => [] as [string, number][]);
		if (ranking.length === 0) return empty;
		const order = new Map(ranking.map(([noteId], index) => [noteId, index]));

		const rows: {
			id: string; userHost: string; reactions: Record<string, number>; originCounts: NoteOriginCounts;
			listStatus: NoteOriginEngagementListStatus | null; federated: number; linked: number; unlinked: number;
		}[] = await this.db.query(`
			SELECT n."id", n."userHost", n."reactions", n."originCounts", e."listStatus",
				(SELECT COUNT(*) FROM "note_reaction" r WHERE r."noteId" = n."id")::int AS "federated",
				(SELECT COUNT(*) FROM "note_origin_reaction" o WHERE o."noteId" = n."id" AND o."userId" IS NOT NULL)::int AS "linked",
				(SELECT COUNT(*) FROM "note_origin_reaction" o WHERE o."noteId" = n."id" AND o."userId" IS NULL)::int AS "unlinked"
			FROM "note" n
			LEFT JOIN "note_origin_engagement" e ON e."noteId" = n."id"
			WHERE n."id" = ANY($1::varchar[]) AND n."userHost" IS NOT NULL AND n."originCounts" IS NOT NULL
		`, [[...order.keys()]]);

		const notes = rows
			.filter(x => !isOriginHostIgnored(this.meta.noteOriginEngagementIgnoredHosts, x.userHost))
			.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
			.slice(0, POPULAR_MAX_NOTES)
			.map(x => {
				const displayed = Object.values(mergeReactionCounts(x.reactions, x.originCounts.reactions ?? {})).reduce((a, b) => a + b, 0);
				return { noteId: x.id, host: x.userHost, displayed, listed: x.federated + x.linked, unlinked: x.unlinked, listStatus: x.listStatus };
			})
			.filter(x => x.displayed > 0);

		// 一覧で持つのは 1 投稿あたり上限までなので、それより多い分は割合に入れない
		const capped = (count: number) => Math.min(count, NOTE_ORIGIN_MAX_LISTED_REACTIONS);
		const displayedReactions = notes.reduce((sum, x) => sum + capped(x.displayed), 0);
		const listedUsers = notes.reduce((sum, x) => sum + Math.min(capped(x.listed), capped(x.displayed)), 0);

		return {
			checked: notes.length,
			displayedReactions,
			listedUsers,
			ratio: ratio(listedUsers, displayedReactions),
			withoutList: notes.filter(x => x.listStatus == null || x.listStatus === 'none').length,
			worst: [...notes]
				.sort((a, b) => (capped(b.displayed) - capped(b.listed)) - (capped(a.displayed) - capped(a.listed)))
				.slice(0, 5)
				.filter(x => x.displayed > x.listed),
		};
	}
}
