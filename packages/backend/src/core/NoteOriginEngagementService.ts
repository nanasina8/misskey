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
import { NoteOriginActorService } from '@/core/NoteOriginActorService.js';
import { NoteOriginEngagementMetricsService } from '@/core/NoteOriginEngagementMetricsService.js';
import { LoggerService } from '@/core/LoggerService.js';
import type Logger from '@/logger.js';
import { trackPromise } from '@/misc/promise-tracker.js';
import { pureRenoteSql } from '@/misc/is-renote.js';
import { isOriginHostIgnored, normalizeOriginHost } from '@/misc/note-origin-counts.js';
import { FeaturedService } from '@/core/FeaturedService.js';
import type { NoteOriginCounts } from '@/models/Note.js';
import {
	actorKey,
	compareOriginIds,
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
/** 1 つの投稿について、発信元のリアクションの一覧として持つ行の数の目安（全部を取り直すときの上限） */
export const NOTE_ORIGIN_MAX_LISTED_REACTIONS = MAX_REACTION_PAGES * MISSKEY_PAGE_SIZE;

/** 一覧の取得を始めてよい回数の、1 時間あたりの上限（開く人ごと・発信元ごと） */
const MAX_LIST_SYNCS_PER_USER_HOUR = 60;
const MAX_LIST_SYNCS_PER_ORIGIN_HOUR = 300;
/**
 * タイムラインでリアクションなどにカーソルを乗せたときの取得は、開いたときとは別に数える
 * （乗せただけで、開いたときの分まで使い切らないように。発信元ごとの分は全体の半分まで）
 */
const MAX_HOVER_LIST_SYNCS_PER_USER_HOUR = 120;
const MAX_HOVER_LIST_SYNCS_PER_ORIGIN_HOUR = 150;
/**
 * 誰かが開いた・乗せたことで、発信元へ数を取りに行く回数の、1 時間あたりの上限（開く人ごと・発信元ごと）。
 * ふつうの使い方では届かない数にしてある（API を直接たたいて、発信元へ大量に通信させる使い方を止めるためのもの）
 */
const MAX_ON_DEMAND_STATS_PER_USER_HOUR = 300;
const MAX_ON_DEMAND_STATS_PER_ORIGIN_HOUR = 1000;
/** 1 つのプロセスで同時に走らせる一覧の取得の数 */
const MAX_ACTIVE_LIST_SYNCS = 4;

/** 詳細を開いた投稿で、その場で新しく登録を試す人数と、かけてよい時間（残りは裏の定期取得が、よく出てくる人から登録する） */
const ON_DEMAND_RESOLVE_MAX = 200;
const ON_DEMAND_RESOLVE_TIME = 1000 * 60 * 3;

/** 同じサーバーへ続けて頼むときに空ける間隔 */
const REQUEST_GAP = 300;
const REQUEST_TIMEOUT = 8000;
/** 同じサーバーへの頼みごとを待たせてよい数。超えたら断る（遅い相手に引きずられないため） */
const MAX_HOST_QUEUE = 40;
/** 未ログインを断るサーバーには、しばらく頼まない */
const RESTRICTED_HOST_TTL = 1000 * 60 * 60;
/** 一覧の取得で「頼みすぎ」（429）と言われた相手に、このプロセスから一覧を頼まない時間 */
const LIST_RATE_LIMITED_PAUSE = 1000 * 60 * 15;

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
/**
 * 取りそびれた投稿の拾い直し。機能を入れる前の投稿や、取りきれないうちに 72 時間を過ぎた投稿のうち、
 * こちらに反応が届いているもの（人の目に触れやすい投稿）だけ、1 週間以内なら 1 回取る。
 */
const SWEEP_CATCH_UP = { stage: 3, afterMs: 1000 * 60 * 60 * 72, maxAgeMs: 1000 * 60 * 60 * 24 * 7, minEngagement: 0 } as const;
/** 1 回の定期取得で、段階ごとに拾う投稿の数の上限（こちらに反応が届いている投稿を先に、その中では新しい順） */
const SWEEP_MAX_NOTES_PER_STAGE = 3000;
/** 1 回の定期取得で出す頼みごとの数の上限（全体・相手ごと） */
const SWEEP_MAX_REQUESTS_PER_RUN = 600;
const SWEEP_MAX_REQUESTS_PER_HOST = 10;
/** まとめ取得の無い相手には、こちらに反応が 1 件でもある投稿だけ 1 件ずつ頼む（1 回の定期取得で相手ごとにこの数まで） */
const SWEEP_SINGLE_PER_HOST = 10;
/** まとめ取得の無い相手で、1 件ずつの取得がこの数だけ続けて失敗したら、その回はやめてしばらく頼まない */
const SWEEP_SINGLE_FAILURES_PER_HOST = 3;
const SWEEP_HOST_CONCURRENCY = 6;
/** 1 回の定期取得で使ってよい時間（数 → 一覧 → 人の登録の順に進め、合わせて 30 分ごとの次の回までに終える） */
const SWEEP_TIME_BUDGET = 1000 * 60 * 10;
const SWEEP_LIST_TIME_BUDGET = 1000 * 60 * 8;
const SWEEP_RESOLVE_TIME_BUDGET = 1000 * 60 * 6;
const SWEEP_LOCK_TTL = 1000 * 60 * 28;
/** 数・一覧・人の登録を合わせた、1 回の定期取得の持ち時間。鍵が切れる前（次の回が始まる前）に必ず切り上げる */
const SWEEP_TOTAL_BUDGET = 1000 * 60 * 25;

/**
 * 裏の定期取得で、誰が反応したかの一覧も取る（はなみTL やタイムラインの吹き出しで、開かれていない投稿の人も出せるように）。
 * 対象は、発信元の反応がしきい値（サーバー設定）以上の投稿と、はなみTL の人気の候補に入っている投稿。
 * 一覧を取ったときより発信元の数が増えていたら、増えた分を取り足す。
 */
const SWEEP_LIST_MAX_AGE = 1000 * 60 * 60 * 24 * 7;

/**
 * 裏で一覧を取る投稿の古さの上限（ミリ秒）。
 * 一覧を残す日数（サーバー設定）より古い投稿は、取ってもすぐ消すことになる（取っては消すの繰り返しになる）ので、取らない。
 */
export function noteOriginListSweepMaxAge(retentionDays: number): number {
	return retentionDays > 0 ? Math.min(SWEEP_LIST_MAX_AGE, retentionDays * 1000 * 60 * 60 * 24) : SWEEP_LIST_MAX_AGE;
}
const SWEEP_LIST_MAX_CANDIDATES = 3000;
/** 1 回の定期取得で、一覧のために出す頼みごとの数の上限（全体・相手ごと） */
const SWEEP_MAX_LIST_REQUESTS_PER_RUN = 1200;
const SWEEP_MAX_LIST_REQUESTS_PER_HOST = 150;
/** 同じ相手で、一覧の取得がこの数だけ続けて失敗したら、その回はやめる */
const SWEEP_LIST_FAILURES_PER_HOST = 3;
/** 一覧の取得に失敗した投稿を、裏で試し直すまでの間隔 */
const SWEEP_LIST_ERROR_RETRY = 1000 * 60 * 60 * 2;
/** はなみTL の人気の候補として見る数（人気・発見の候補づくりと同じ深さ） */
const SWEEP_LIST_FEATURED_POOL = 500;
/** 1 回の定期取得で新しく登録を試す人数は、少なくともこの数（1 日の上限 ÷ 24 と比べて大きい方） */
const SWEEP_RESOLVE_MIN_PER_RUN = 20;
/** 残す日数を過ぎた一覧を、1 回の定期取得で消す投稿の数 */
const SWEEP_LIST_EXPIRE_BATCH = 300;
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
/** 取ってから 1 週間たった記録は消す（表示用の数は note."originCounts" に残る。人の一覧を取った投稿の記録は、一覧を消すまで残す） */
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
	/** 誰が反応したかの一覧の取得（取る時期が来ていた投稿・取れた投稿・失敗した投稿・頼みごと・増えた行・取りきれなかったか） */
	lists: { due: number; synced: number; failed: number; requests: number; rows: number; truncated: boolean };
	/** 人の結び付け（もう登録されていた人を結び付けた行・新しく登録を試した人・登録できた人・できなかった人・1 日の上限に届いたか） */
	people: { linked: number; attempted: number; registered: number; failed: number; capReached: boolean };
	/** 残す日数を過ぎて、一覧を消した投稿の数 */
	expiredLists: number;
};

type SweepCandidate = {
	note: Pick<MiNote, 'id' | 'uri' | 'userHost' | 'visibility' | 'replyId' | 'reactions'>;
	target: OriginTarget;
	stage: number;
	/** この段階の取得は、投稿からこれだけたった後のもの（その後に取ってあれば頼まない） */
	afterMs: number;
	localReactionCount: number;
	localRenoteCount: number;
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
		/** 一覧に出てきた知らない人を、いま登録しているところか */
		resolving: boolean;
	};
};

/**
 * 一覧を取りに行くきっかけ。
 * - open: 投稿の詳細を開いた（リアクションもリノートも取り、知らない人の登録も始める）
 * - reactionsHover / renotesHover: タイムラインなどで、リアクション／リノートにカーソルを乗せた（乗せた方の一覧だけを取る）
 */
export type NoteOriginListTrigger = 'open' | 'reactionsHover' | 'renotesHover';

/** 取りに行く一覧 */
type ListScope = { reactions: boolean; renotes: boolean };

/** 一覧の取得に使う、投稿ごとの記録の列 */
type ListSyncState = Pick<MiNoteOriginEngagement,
	'fetchedAt' | 'reactions' | 'reactionCount' | 'renoteCount' | 'listReactionCount' | 'reactionListCursor' | 'renoteListCursor' | 'reactionListComplete' | 'renoteListComplete'>;

type ListSyncResult = {
	ok: boolean;
	/** 発信元が、未ログインには見せないと答えた／頼みすぎと答えた（その相手への残りの取得をやめる合図） */
	restricted: boolean;
	rateLimited: boolean;
	/** 増えた行（リアクション＋リノート） */
	rows: number;
};

/** 頼みごとの数の残り。parent があれば、そちらからも引く（相手ごとの上限と、全体の上限） */
type RequestBudget = { left: number; used: number; parent?: RequestBudget };

function takeRequest(budget: RequestBudget | undefined): boolean {
	for (let b = budget; b != null; b = b.parent) {
		if (b.left <= 0) return false;
	}
	for (let b = budget; b != null; b = b.parent) {
		b.left--;
		b.used++;
	}
	return true;
}

type FetchedList<T> = {
	items: T[];
	/** 最後までめくれたか */
	complete: boolean;
	/** 時間切れ・頼みごとの上限で、途中でやめたか（ページ数の上限で打ち切ったときは false） */
	interrupted: boolean;
	/** 発信元が返した行の数（読めずに捨てた行も含む） */
	rawCount: number;
	/** いちばん新しいものの、発信元での ID（分かる場合） */
	newestId: string | null;
	/** 前に取った続きだけを取ったか（false なら全部を取り直した） */
	incremental: boolean;
};

/** 取りに行かなかった一覧は null */
type FetchedLists = {
	reactions: FetchedList<OriginReactionItem> | null;
	renotes: FetchedList<OriginRenoteItem> | null;
};

type ListSweepCandidate = {
	noteId: string;
	uri: string;
	userHost: string;
	target: OriginTarget;
	/** はなみTL の人気の候補に入っているか */
	featured: boolean;
	/** リノートの一覧も取るか（リノートがあると分かっている投稿だけ） */
	wantRenotes: boolean;
	/** 一覧を取るのに要りそうな頼みごとの数 */
	estimatedRequests: number;
	state: ListSyncState;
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
/** 発信元が、頼みすぎと答えた（429） */
class OriginRateLimitedError extends Error {}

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
 * - 発信元の言い分で、こちらでは確かめられない。はなみTL の人気には、重み（サーバー設定）をかけて足す。
 * - 同じものが連合で届いたら、届いた方を正として参考の行は消す（ReactionService / NoteCreateService 側）。
 * - 未ログインを断るサーバーには取りに行かない（回避しない）。
 * - 誰が反応したかの一覧は、人を登録できていなくても先に保存する（知っている人はすぐ出せる）。
 *   知らない人の登録は NoteOriginActorService が後から進め、登録できた人から行に結び付ける。
 */
@Injectable()
export class NoteOriginEngagementService {
	private logger: Logger;
	private hostChains = new Map<string, Promise<unknown>>();
	private hostQueueSizes = new Map<string, number>();
	private restrictedHosts = new Map<string, number>();
	/**
	 * 一覧（誰が反応したか）だけを、しばらく頼まない相手。
	 * 数の取得の「未ログインを断る相手」（restrictedHosts）とは分けて持つ。一覧だけ断る相手で、数の取得まで止めないため
	 */
	private listPausedHosts = new Map<string, number>();
	private statsInflight = new Map<string, Promise<MiNoteOriginEngagement>>();
	private activeListSyncs = 0;
	/** このプロセスで、裏の定期取得が動いている間だけ入っている */
	private runningSweep: Promise<unknown> | null = null;
	/** 一覧の 1 ページぶん（100 件）を満たして返したことのある相手（`サーバー エンドポイント`）。件数の少ないページを最後とみなしてよいかの判断に使う */
	private fullPageHosts = new Set<string>();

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
		private noteOriginActorService: NoteOriginActorService,
		private metricsService: NoteOriginEngagementMetricsService,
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
	 * `trigger` は、詳細を開いたとき（open）か、タイムラインなどでカーソルを乗せたとき（reactionsHover / renotesHover）か。
	 * カーソルを乗せたときは、乗せた方の一覧を取るだけで、数の取り直しも、知らない人の登録も始めない
	 * （登録は裏の定期取得が、よく出てくる人から進める）。
	 */
	@bindThis
	public async get(note: MiNote, opts: { syncLists?: boolean; requesterId?: string | null; trigger?: NoteOriginListTrigger } = {}): Promise<NoteOriginEngagementView> {
		if (!this.meta.enableNoteOriginEngagement) return this.emptyView('disabled');
		if (!this.isApplicable(note)) return this.emptyView('notApplicable');

		// 信用しないサーバーには取りに行かない。取ってあった分は、管理者が確かめられるようにそのまま返す
		if (this.isHostIgnored(note.userHost!)) {
			const stored = await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id });
			if (stored == null) return this.emptyView('ignored');
			return { ...this.toView(stored, await this.effectiveListStatus(stored), { unresolvedUserCount: stored.unresolvedUserCount, resolving: false }), state: 'ignored' };
		}

		const trigger = opts.trigger ?? 'open';
		let row = await this.noteOriginEngagementsRepository.findOneBy({ noteId: note.id });

		// カーソルを乗せただけのときは、数を取り直さない（まだ一度も取っていない投稿だけ取る）。
		// 一覧のために 1 回余分に頼むことになるのと、取得に失敗している投稿を、乗せるたびに取り直さないため
		if (row == null || (trigger === 'open' && this.isStatsStale(row))) {
			// 誰かが開いた・乗せたことで発信元へ頼む回数にも、人ごと・発信元ごとの上限を置く（裏の定期取得は別に数える）
			if (await this.takeStatsBudget(opts.requesterId ?? null, note)) {
				row = await this.refreshStatsOnce(note, row);
			} else {
				await this.metricsService.add({ statsDeclinedBudget: 1 });
				// 取ってある数があればそれを返す。無ければ、何も取らずに返す（記録は残さない。次に開いたときに取る）
				if (row == null) return { ...this.emptyView('error'), detail: 'too many on-demand requests' };
			}
		}

		let listStatus = await this.effectiveListStatus(row);
		// 一覧を取ったことのない投稿では、行を数えに行かない
		const hasList = row.listStatus !== 'none';
		let unresolvedUserCount = hasList ? await this.noteOriginActorService.countUnresolved(note.id) : 0;

		if (opts.syncLists && row.status === 'ok' && listStatus !== 'syncing') {
			const scope = this.staleLists(row, listStatus, trigger, note.renoteCount);
			if (scope.reactions || scope.renotes) {
				const target = detectOriginTarget(note.uri);
				// 数を取り直さない取得（カーソルを乗せたとき・数を取ったばかりのとき）でも、相手へ取りに行ってよいかを毎回確かめる
				// （数を取った後で、連合を止めた・ブロックした・凍結した相手や、頼みすぎと言われて休んでいる相手には頼まない）
				if (target != null && await this.canFetchListsFrom(note.userHost!, target.host) && !await this.isRateLimitedHost(target.host)) {
					const token = await this.acquireListLock(note.id);
					if (token == null) {
						listStatus = 'syncing';
					} else {
						let started = false;
						try {
							// 混んでいる・頼まれすぎのときは、今回は取りに行かず、今ある一覧を返す（見送った回数は数えておく）
							if (this.activeListSyncs >= MAX_ACTIVE_LIST_SYNCS) {
								await this.metricsService.add({ listDeclinedBusy: 1 });
							} else if (!await this.takeListSyncBudget(opts.requesterId ?? null, target.host, trigger)) {
								await this.metricsService.add({ listDeclinedBudget: 1 });
							} else {
								await this.noteOriginEngagementsRepository.update({ noteId: note.id }, { listStatus: 'syncing' });
								listStatus = 'syncing';
								started = true;
								trackPromise(this.syncListsOnDemand(note, target, token, row, scope, trigger));
							}
						} finally {
							// 始めなかった（途中で失敗した場合も含む）ときは、鍵を残さない
							if (!started) await this.releaseListLock(note.id, token).catch(() => {});
						}
					}
				}
			} else if (listStatus === 'done' && trigger === 'open' && unresolvedUserCount > 0) {
				// 一覧は取ったばかり（裏の定期取得など）。まだ登録できていない人が残っていれば、続きを登録する
				await this.noteOriginActorService.startResolvingNote(note.id, { maxActors: ON_DEMAND_RESOLVE_MAX, timeBudget: ON_DEMAND_RESOLVE_TIME }).catch(() => {});
			}
		}

		// 登録が進んでいる間は、数え直す（すぐ上で数えた後に、別の取得が終わっていることがある）
		const resolving = hasList || listStatus === 'syncing' ? await this.noteOriginActorService.isResolving(note.id) : false;
		if (resolving) unresolvedUserCount = await this.noteOriginActorService.countUnresolved(note.id);

		return this.toView(row, listStatus, { unresolvedUserCount, resolving });
	}

	/**
	 * 誰かが開いた・カーソルを乗せた投稿の一覧を取る。開いたときは、続けて知らない人の登録も始める。
	 */
	private async syncListsOnDemand(note: MiNote, target: OriginTarget, token: string, row: MiNoteOriginEngagement, scope: ListScope, trigger: NoteOriginListTrigger): Promise<void> {
		this.activeListSyncs++;
		try {
			const result = await this.syncLists(note, target, token, row, { scope, deadline: Date.now() + LIST_TIME_BUDGET });
			if (result.ok && trigger === 'open') {
				// 行が増えたときは、登録を終えたばかりでも、もう一度始める
				await this.noteOriginActorService.startResolvingNote(note.id, { maxActors: ON_DEMAND_RESOLVE_MAX, timeBudget: ON_DEMAND_RESOLVE_TIME, force: result.rows > 0 });
			}
		} catch (err) {
			this.logger.warn(`failed to sync lists of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.activeListSyncs--;
		}
	}

	//#region 数

	private isStatsStale(row: MiNoteOriginEngagement): boolean {
		const age = Date.now() - row.fetchedAt.getTime();
		if (row.status === 'ok') return age > STATS_TTL_OK;
		if (row.status === 'error') return age > STATS_TTL_ERROR;
		return age > STATS_TTL_SETTLED;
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
			renoteListSyncedAt: prev?.renoteListSyncedAt ?? null,
			listReactionCount: prev?.listReactionCount ?? null,
			reactionListCursor: prev?.reactionListCursor ?? null,
			renoteListCursor: prev?.renoteListCursor ?? null,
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

	private isListPaused(host: string): boolean {
		const key = host.toLowerCase();
		const until = this.listPausedHosts.get(key);
		if (until == null) return false;
		if (until > Date.now()) return true;
		this.listPausedHosts.delete(key);
		return false;
	}

	private pauseLists(host: string, ms: number): void {
		if (this.listPausedHosts.size > 5000) this.listPausedHosts.clear();
		this.listPausedHosts.set(host.toLowerCase(), Date.now() + ms);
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
	 *
	 * 数を取ったあと、続けて次のことをする。
	 * 1. 誰が反応したかの一覧を取る（発信元の反応がしきい値以上の投稿と、はなみTL の人気の候補）
	 * 2. 一覧の行のうち、もう登録されている人を結び付け、知らない人を 1 日の上限の範囲で登録する
	 * 3. 残す日数を過ぎた一覧を消す
	 */
	@bindThis
	public async sweep(): Promise<NoteOriginSweepRun | null> {
		if (this.runningSweep != null) return null;

		const promise = this.runSweep();
		this.runningSweep = promise;
		try {
			return await promise;
		} finally {
			this.runningSweep = null;
		}
	}

	/**
	 * 定期ジョブから呼ぶ。定期取得を始めて、終わるのを待たずに返る。
	 *
	 * 数 → 一覧 → 人の登録と進めると 20 分ほどかかることがある。定期ジョブは 1 つずつ順番に動くので、
	 * 終わるまで待つと、その間ほかの定期ジョブ（AI 投稿チェックや、はなみTL の作り置きなど）が動けなくなる。
	 * 2 つ重ならないことは、sweep() の中の鍵と、このプロセスで動いている間の印で守っている。
	 */
	@bindThis
	public startSweep(): void {
		trackPromise(this.sweep().catch(err => {
			this.logger.error(`sweep failed: ${err instanceof Error ? err.message : String(err)}`);
		}));
	}

	private async runSweep(): Promise<NoteOriginSweepRun | null> {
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
			lists: { due: 0, synced: 0, failed: 0, requests: 0, rows: 0, truncated: false },
			people: { linked: 0, attempted: 0, registered: 0, failed: 0, capReached: false },
			expiredLists: 0,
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
				const noteTime = this.idService.parse(candidate.note.id).date.getTime();
				if (candidate.prev != null && candidate.prev.status === 'ok' && candidate.prev.fetchedAt.getTime() >= noteTime + candidate.afterMs) {
					fresh.push(candidate);
					continue;
				}
				const key = `${candidate.target.route} ${candidate.target.host}`;
				const list = byHost.get(key) ?? [];
				list.push(candidate);
				byHost.set(key, list);
			}
			// 1 回に頼める数には上限があるので、こちらに反応が届いている投稿（人の目に触れやすい投稿）を先に、その中では反応の多い順・新しい順に頼む
			for (const [key, list] of byHost) {
				list.sort((a, b) =>
					Number(b.hasLocalSignal) - Number(a.hasLocalSignal)
					|| (b.localReactionCount + b.localRenoteCount) - (a.localReactionCount + a.localRenoteCount)
					|| (a.note.id < b.note.id ? 1 : -1));
				byHost.set(key, interleaveByStage(list));
			}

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

			// 数が新しくなったので、誰が反応したかの一覧 → 人の結び付け → 古い一覧の片付け、の順に進める。
			// どれかが失敗しても、ほかは続ける（数の取得の結果は、もう保存してある）
			// 前の段が持ち時間を少し超えても、全体の持ち時間は超えない
			const hardDeadline = run.startedAt.getTime() + SWEEP_TOTAL_BUDGET;
			await this.sweepLists(run, Math.min(Date.now() + SWEEP_LIST_TIME_BUDGET, hardDeadline)).catch(err => {
				this.logger.warn(`sweep of lists failed: ${err instanceof Error ? err.message : String(err)}`);
			});
			await this.sweepPeople(run, Math.min(Date.now() + SWEEP_RESOLVE_TIME_BUDGET, hardDeadline)).catch(err => {
				this.logger.warn(`sweep of people failed: ${err instanceof Error ? err.message : String(err)}`);
			});
			await this.expireOldLists(run).catch(err => {
				this.logger.warn(`failed to expire old lists: ${err instanceof Error ? err.message : String(err)}`);
			});
		} finally {
			run.finishedAt = new Date();
			await this.redisClient.eval(RELEASE_LOCK_SCRIPT, 1, SWEEP_LOCK_KEY, token).catch(() => {});
			await this.redisClient.multi()
				.lpush(SWEEP_RUNS_KEY, JSON.stringify(run))
				.ltrim(SWEEP_RUNS_KEY, 0, SWEEP_RUNS_KEEP - 1)
				.exec()
				.catch(() => {});
		}

		this.logger.info(`sweep: due=${run.due} checked=${run.checked} found=${run.found} requests=${run.requests.bulk}+${run.requests.single} failed=${run.requests.failed} credited=${run.credited}${run.truncated ? ' (truncated)' : ''}`
			+ ` | lists: due=${run.lists.due} synced=${run.lists.synced} failed=${run.lists.failed} requests=${run.lists.requests} rows=${run.lists.rows}${run.lists.truncated ? ' (truncated)' : ''}`
			+ ` | people: linked=${run.people.linked} attempted=${run.people.attempted} registered=${run.people.registered}${run.people.capReached ? ' (cap)' : ''}`
			+ (run.expiredLists > 0 ? ` | expired lists=${run.expiredLists}` : ''));
		return run;
	}

	/** 管理画面向け: 最近の定期取得の記録（新しい順） */
	@bindThis
	public async getSweepRuns(): Promise<NoteOriginSweepRun[]> {
		const rows = await this.redisClient.lrange(SWEEP_RUNS_KEY, 0, SWEEP_RUNS_KEEP - 1);
		return rows.flatMap(row => {
			try {
				const x = JSON.parse(row) as NoteOriginSweepRun & { startedAt: string; finishedAt: string };
				return [{
					...x,
					startedAt: new Date(x.startedAt),
					finishedAt: new Date(x.finishedAt),
					// 前の版の記録には無い項目
					lists: x.lists ?? { due: 0, synced: 0, failed: 0, requests: 0, rows: 0, truncated: false },
					people: x.people ?? { linked: 0, attempted: 0, registered: 0, failed: 0, capReached: false },
					expiredLists: x.expiredLists ?? 0,
				}];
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

		for (const def of [...SWEEP_STAGES, SWEEP_CATCH_UP]) {
			// 拾い直しは、こちらに反応が届いている投稿だけ
			const localSignalOnly = def === SWEEP_CATCH_UP;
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
					AND ($8::boolean = FALSE OR n."reactions" <> '{}'::jsonb OR n."renoteCount" > 0)
				ORDER BY (n."reactions" <> '{}'::jsonb OR n."renoteCount" > 0) DESC, n."id" DESC
				LIMIT $7
			`, [this.idService.gen(now - def.maxAgeMs), this.idService.gen(now - def.afterMs), skipHosts, noBulkHosts, def.stage, def.minEngagement, SWEEP_MAX_NOTES_PER_STAGE, localSignalOnly]);

			for (const row of rows) {
				const existing = byId.get(row.id);
				if (existing != null) {
					existing.stage = Math.max(existing.stage, def.stage);
					existing.afterMs = Math.max(existing.afterMs, def.afterMs);
					continue;
				}
				const target = detectOriginTarget(row.uri);
				if (target == null || normalizeOriginHost(target.host) !== normalizeOriginHost(row.userHost)) continue;
				if (!await isSweepableHost(row.userHost)) continue;
				byId.set(row.id, {
					note: { id: row.id, uri: row.uri, userHost: row.userHost, visibility: row.visibility, replyId: row.replyId, reactions: row.reactions },
					target,
					stage: def.stage,
					afterMs: def.afterMs,
					localReactionCount: row.localReactionCount,
					localRenoteCount: row.localRenoteCount,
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

	/**
	 * いま取りに行くべき一覧（古くなっているもの）。
	 * 詳細を開いたときは両方、カーソルを乗せたときは、乗せた方（リアクションかリノート）だけを見る。
	 */
	private staleLists(row: MiNoteOriginEngagement, listStatus: NoteOriginEngagementListStatus, trigger: NoteOriginListTrigger, localRenoteCount: number): ListScope {
		const now = Date.now();
		// 取得に失敗した直後は、少し空けてから試し直す
		// （「取得中」のまま鍵が切れている＝プロセスが途中で落ちたときは、失敗の時刻が無いので、すぐ取り直してよい）
		if (listStatus === 'error' && row.listStatus !== 'syncing' && row.listSyncedAt != null && now - row.listSyncedAt.getTime() <= LIST_TTL_ERROR) {
			return { reactions: false, renotes: false };
		}
		const stale = (at: Date | null) => listStatus !== 'done' || at == null || now - at.getTime() > LIST_TTL;
		return {
			// 発信元にリアクションが 1 つも無ければ、一覧は頼まない
			reactions: trigger !== 'renotesHover' && (row.reactionCount ?? 0) > 0 && stale(row.listSyncedAt),
			// リノートは、発信元に 1 つも無いと分かっているときは頼まない
			// （Misskey 系のまとめ取得はリノートの数を答えないので、数が分からない投稿でも、詳細を開いたときは頼む）。
			// リノートのボタンにカーソルを乗せただけのとき（リノートしようとして乗せることが多い）は、
			// 発信元かこのサーバーに 1 つはあると分かっている投稿に限る
			renotes: trigger !== 'reactionsHover'
				&& (trigger === 'renotesHover' ? (row.renoteCount ?? localRenoteCount) > 0 : row.renoteCount !== 0)
				&& stale(row.renoteListSyncedAt),
		};
	}

	/**
	 * 誰が反応したかの一覧を発信元から取って保存する。鍵（token）は呼ぶ側が取っておき、ここで放す。
	 * `scope` で、リアクションとリノートのどちらを取るかを選ぶ（取らない方の行は、そのまま残る）。
	 *
	 * 人を登録できていなくても、行は先に保存する。もう登録されている人はその場で結び付け（通信なし）、
	 * 知らない人の行は userId を空にしておく（NoteOriginActorService が後から登録して埋める）。
	 * こうしておけば、知っている人はすぐ一覧に出せる。
	 */
	private async syncLists(
		note: Pick<MiNote, 'id' | 'uri'>,
		target: OriginTarget,
		token: string,
		state: ListSyncState,
		opts: { scope: ListScope; deadline: number; budget?: RequestBudget },
	): Promise<ListSyncResult> {
		const result: ListSyncResult = { ok: false, restricted: false, rateLimited: false, rows: 0 };

		try {
			const fetched = target.route === 'misskey-api'
				? await this.fetchMisskeyLists(target, state, await this.listCursors(note.id, state, opts.scope), opts)
				: await this.fetchMastodonLists(target, state, opts);

			// このサーバーの人の反応は、このサーバーが正（発信元の言い分では持たない）。連合を止めている相手の人も持たない
			const reactions = fetched.reactions == null ? [] : this.dedupe(fetched.reactions.items.filter(x => this.isAllowedActorHost(x.host)), x => actorKey(x));
			const renotes = fetched.renotes == null ? [] : this.dedupe(fetched.renotes.items.filter(x => this.isAllowedActorHost(x.host)), x => x.remoteUri ?? `acct:${actorKey(x)}`);

			const userIds = await this.lookupKnownUsers([...reactions, ...renotes]);
			const now = new Date();

			// ID は日時から振る（連合で届いた分と混ぜて新しい順に並べるため）。
			// 日時を答えないサーバーの分は、投稿の日時の直後に置いて一覧の下側に並べる。
			// 古い方から振って順番を保つ（全部を取り直したときは新しい順に返ってくるので、逆にたどる）。
			const noteTime = this.idService.parse(note.id).date.getTime();
			let undatedSeq = 0;
			const idFor = (date: Date | null) => this.idService.gen(date?.getTime() ?? (noteTime + (++undatedSeq)));

			const reactionRows: MiNoteOriginReaction[] = [];
			let federatedReactions = 0;
			if (fetched.reactions != null) {
				// 連合で届いているものは、そちらが正。参考の行としては持たない。
				const knownReactionUserIds = new Set((await this.noteReactionsRepository.find({
					where: { noteId: note.id },
					select: { userId: true },
				})).map(x => x.userId));
				federatedReactions = knownReactionUserIds.size;

				// 前回もあった行は同じ ID を使い回す（取り直しの前後でページをめくっても、同じ行が 2 度出ないように）
				const prevIds = new Map((await this.noteOriginReactionsRepository.find({
					where: { noteId: note.id },
					select: { id: true, remoteKey: true },
				})).map(x => [x.remoteKey, x.id]));

				for (const item of fetched.reactions.incremental ? reactions : [...reactions].reverse()) {
					const userId = userIds.get(actorKey(item)) ?? null;
					if (userId != null && knownReactionUserIds.has(userId)) continue;
					if (!prevIds.has(actorKey(item))) result.rows++;
					reactionRows.push({
						id: prevIds.get(actorKey(item)) ?? idFor(item.reactedAt),
						noteId: note.id,
						userId,
						username: item.username,
						host: item.host,
						remoteKey: actorKey(item),
						remoteId: item.remoteId,
						actorUri: item.actorUri != null && item.actorUri.length <= 512 ? item.actorUri : null,
						reaction: item.reaction,
						route: target.route,
						reactedAt: item.reactedAt,
						fetchedAt: now,
					});
				}
			}

			undatedSeq = 0;
			const renoteRows: MiNoteOriginRenote[] = [];
			if (fetched.renotes != null) {
				const knownRenotes = await this.notesRepository.find({
					where: { renoteId: note.id },
					select: { userId: true, uri: true },
				});
				const knownRenoteUserIds = new Set(knownRenotes.map(x => x.userId));
				const knownRenoteUris = new Set(knownRenotes.map(x => x.uri).filter((x): x is string => x != null));

				const prevIds = new Map((await this.noteOriginRenotesRepository.find({
					where: { noteId: note.id },
					select: { id: true, remoteKey: true },
				})).map(x => [x.remoteKey, x.id]));

				for (const item of fetched.renotes.incremental ? renotes : [...renotes].reverse()) {
					const userId = userIds.get(actorKey(item)) ?? null;
					if (item.remoteUri != null && knownRenoteUris.has(item.remoteUri)) continue;
					if (userId != null && knownRenoteUserIds.has(userId)) continue;
					const remoteKey = item.remoteUri ?? `acct:${actorKey(item)}`;
					if (!prevIds.has(remoteKey)) result.rows++;
					renoteRows.push({
						id: prevIds.get(remoteKey) ?? idFor(item.renotedAt),
						noteId: note.id,
						userId,
						username: item.username,
						host: item.host,
						remoteKey,
						remoteUri: item.remoteUri,
						actorUri: item.actorUri != null && item.actorUri.length <= 512 ? item.actorUri : null,
						isQuote: item.isQuote,
						route: target.route,
						renotedAt: item.renotedAt,
						fetchedAt: now,
					});
				}
			}

			// 時間がかかりすぎて鍵が切れ、別の取得が始まっていたら、そちらに任せて書かない
			if (!await this.holdListLock(note.id, token)) {
				this.logger.info(`lost the list lock of ${note.uri}; leaving it to the newer sync`);
				result.rows = 0;
				return result;
			}

			await this.db.transaction(async manager => {
				if (fetched.reactions != null) {
					// 全部を取り直すつもりが、時間切れ・頼みごとの上限で途中までしか取れなかったときは、前の行を消さずに足すだけにする
					// （取り切れていた一覧を、途中までの一覧で置き換えない。次の回に最初から取り直して、そのとき入れ替える）
					if (fetched.reactions.incremental || fetched.reactions.interrupted) {
						// 続きだけを取ったときは足す。同じ人が付け直していたら、新しい方に置き換える（行の ID と結び付けた人はそのまま）
						for (let i = 0; i < reactionRows.length; i += 500) {
							await manager.createQueryBuilder().insert().into(this.noteOriginReactionsRepository.target).values(reactionRows.slice(i, i + 500))
								.orUpdate(['reaction', 'remoteId', 'reactedAt', 'fetchedAt', 'route'], ['noteId', 'remoteKey']).execute();
						}
					} else {
						// 発信元で取り消されたものが残らないよう、全部を取り直したときは入れ替える
						await manager.delete(this.noteOriginReactionsRepository.target, { noteId: note.id });
						// 万一ほかの取得と重なっても、同じ人は 1 行にする
						for (let i = 0; i < reactionRows.length; i += 500) {
							await manager.createQueryBuilder().insert().into(this.noteOriginReactionsRepository.target).values(reactionRows.slice(i, i + 500)).orIgnore().execute();
						}
					}
				}

				if (fetched.renotes != null) {
					if (!fetched.renotes.incremental && !fetched.renotes.interrupted) {
						await manager.delete(this.noteOriginRenotesRepository.target, { noteId: note.id });
					}
					for (let i = 0; i < renoteRows.length; i += 500) {
						await manager.createQueryBuilder().insert().into(this.noteOriginRenotesRepository.target).values(renoteRows.slice(i, i + 500)).orIgnore().execute();
					}
				}
			});

			const update: Partial<MiNoteOriginEngagement> = { listStatus: 'done', statusDetail: null };

			if (fetched.reactions != null) {
				const f = fetched.reactions;
				const listed = f.incremental ? (state.listReactionCount ?? 0) + f.rawCount : f.rawCount;
				let cursor = f.newestId ?? (f.incremental ? state.reactionListCursor : null);
				if (f.interrupted && !f.incremental) {
					// 時間切れ・頼みごとの上限で途中までしか取れなかった一覧は、次の回に最初から取り直す
					// （ページ数の上限で打ち切った分は、取り直しても同じなので、取れたところまでを一覧として持つ）
					cursor = null;
				} else if (f.incremental && now.getTime() - state.fetchedAt.getTime() < STATS_TTL_OK * 2) {
					// 続きだけを取り足していると、発信元で取り消された分が残っていく。
					// 持っている数が発信元の数（取ったばかりのとき）を上回ったら、次は全部を取り直す
					const held = await this.noteOriginReactionsRepository.countBy({ noteId: note.id });
					if (held + federatedReactions > (state.reactionCount ?? 0) * 1.05 + 5) cursor = null;
				}
				update.listSyncedAt = now;
				update.reactionListComplete = f.complete && (!f.incremental || state.reactionListComplete);
				// 途中までしか取れなかったときは、取れた数を残す（発信元の数の方が多いままなので、次の回に続きを取りに行く）
				update.listReactionCount = f.interrupted ? listed : Math.max(state.reactionCount ?? 0, listed);
				update.reactionListCursor = cursor;
			}

			if (fetched.renotes != null) {
				const f = fetched.renotes;
				update.renoteListSyncedAt = now;
				update.renoteListComplete = f.complete && (!f.incremental || state.renoteListComplete);
				update.renoteListCursor = f.interrupted && !f.incremental ? null : (f.newestId ?? (f.incremental ? state.renoteListCursor : null));
			}

			update.unresolvedUserCount = await this.noteOriginActorService.countUnresolved(note.id);
			await this.noteOriginEngagementsRepository.update({ noteId: note.id }, update);

			if (fetched.renotes != null) {
				await this.raiseRenoteCountFromList(note.id, state.renoteCount).catch(err => {
					this.logger.warn(`failed to update the renote count of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
				});
			}

			await this.metricsService.add({ listSynced: 1, listRows: result.rows });
			result.ok = true;
			return result;
		} catch (err) {
			this.logger.warn(`failed to sync lists of ${note.uri}: ${err instanceof Error ? err.message : String(err)}`);
			result.rows = 0;
			if (err instanceof OriginRestrictedError) {
				// 一覧だけを断る相手もあるので、数の取得は止めない（数の取得で断られたら、そちらで別に印が付く）
				this.pauseLists(target.host, RESTRICTED_HOST_TTL);
				result.restricted = true;
			}
			if (err instanceof OriginRateLimitedError) {
				// 頼みすぎと言われた相手は、誰かが開いたときの取得でも、裏の定期取得（数・一覧）でも、しばらく休む
				this.pauseLists(target.host, LIST_RATE_LIMITED_PAUSE);
				await this.markSweepHost(target.host, 'rateLimited').catch(() => {});
				result.rateLimited = true;
			}
			await this.metricsService.add({ listFailed: 1 });
			if (!await this.holdListLock(note.id, token).catch(() => false)) return result;
			// 投稿が消えていると更新先が無いが、それは構わない
			await this.noteOriginEngagementsRepository.update({ noteId: note.id }, {
				listStatus: 'error',
				// 失敗した時刻も残す（すぐに何度も取りに行かないため）。前に取れていた一覧はそのまま残る
				listSyncedAt: new Date(),
				statusDetail: `list: ${(err instanceof Error ? err.message : String(err)).slice(0, 480)}`,
			}).catch(() => {});
			return result;
		} finally {
			await this.releaseListLock(note.id, token).catch(() => {});
		}
	}

	/**
	 * 前に取った続きだけを取ればよいか（Misskey 系）。続きから取るなら、前に見たいちばん新しいものの ID を返す。
	 * 1 ページに収まる数なら、取り直しても頼みごとの数は同じなので、取り消されたものが残らないよう全部を取り直す。
	 */
	private async listCursors(noteId: string, state: ListSyncState, scope: ListScope): Promise<{ reactionSinceId: string | null; renoteSinceId: string | null }> {
		const reactionSinceId = scope.reactions
			&& state.reactionListCursor != null
			&& (state.listReactionCount ?? 0) >= MISSKEY_PAGE_SIZE
			// 発信元の数が減っていたら（取り消し）、全部を取り直して消えた分を落とす
			&& (state.reactionCount ?? 0) >= (state.listReactionCount ?? 0)
			? state.reactionListCursor
			: null;

		let renoteSinceId: string | null = null;
		if (scope.renotes && state.renoteListCursor != null && await this.noteOriginRenotesRepository.countBy({ noteId }) >= MISSKEY_PAGE_SIZE) {
			renoteSinceId = state.renoteListCursor;
		}

		return { reactionSinceId, renoteSinceId };
	}

	/**
	 * Misskey のまとめ取得はリノートの数を答えないので、開かれていない投稿では発信元のリノートの数が分からない。
	 * 一覧から分かった数（発信元から取った行＋連合で届いている分）の方が多ければ、表示に使う数もそれに合わせる。
	 * 引用は数えない（リノートの数に入らないため）。数は増やすだけで、減らすのは次に数を取り直したとき。
	 */
	private async raiseRenoteCountFromList(noteId: string, knownCount: number | null): Promise<void> {
		const rows: { listed: number }[] = await this.db.query(`
			SELECT (
				(SELECT COUNT(*) FROM "note_origin_renote" o WHERE o."noteId" = $1 AND o."isQuote" = FALSE)
				+ (SELECT COUNT(*) FROM "note" n WHERE n."renoteId" = $1 AND n."visibility" IN ('public', 'home') AND ${pureRenoteSql('n')})
			)::int AS "listed"
		`, [noteId]);
		const listed = rows[0]?.listed ?? 0;
		if (listed <= (knownCount ?? 0)) return;

		await this.db.query(`
			UPDATE "note_origin_engagement" SET "renoteCount" = $2 WHERE "noteId" = $1 AND COALESCE("renoteCount", 0) < $2
		`, [noteId, listed]);
		await this.db.query(`
			UPDATE "note" SET "originCounts" = jsonb_set("originCounts", '{renoteCount}', to_jsonb($2::int))
			WHERE "id" = $1 AND "originCounts" IS NOT NULL AND COALESCE(("originCounts"->>'renoteCount')::int, 0) < $2
		`, [noteId, listed]);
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

	/**
	 * 一覧に出てきた人のうち、もうこのサーバーに登録されている人を探す（通信なし）。鍵は `名前@サーバー`（小文字）。
	 */
	private async lookupKnownUsers(actors: OriginActor[]): Promise<Map<string, string>> {
		const userIds = new Map<string, string>();

		const byHost = new Map<string, Set<string>>();
		for (const actor of actors) {
			const names = byHost.get(actor.host);
			if (names != null) names.add(actor.username.toLowerCase()); else byHost.set(actor.host, new Set([actor.username.toLowerCase()]));
		}

		for (const [host, nameSet] of byHost) {
			const names = [...nameSet];
			for (let i = 0; i < names.length; i += 1000) {
				const found = await this.usersRepository.find({
					where: { host, usernameLower: In(names.slice(i, i + 1000)) },
					select: { id: true, usernameLower: true },
				});
				for (const user of found) userIds.set(`${user.usernameLower}@${host.toLowerCase()}`, user.id);
			}
		}

		return userIds;
	}

	/**
	 * Misskey の一覧の 1 ページを頼んで読む。断られた・頼みすぎ・形がおかしい、は投げる。
	 */
	private async requestMisskeyPage<T>(host: string, endpoint: string, body: Record<string, unknown>, parse: (json: unknown) => T | null): Promise<T> {
		const res = await this.request(host, `https://${host}/api/${endpoint}`, body);
		if (res.status !== 200) {
			const code = errorCodeOf(res.json);
			const message = `${endpoint}: http ${res.status}${code ? ` ${code}` : ''}`;
			if (res.status === 401 || res.status === 403 || code === 'CONTENT_RESTRICTED_BY_SERVER' || code === 'CREDENTIAL_REQUIRED') {
				throw new OriginRestrictedError(message);
			}
			if (res.status === 429) throw new OriginRateLimitedError(message);
			throw new Error(message);
		}

		const parsed = parse(res.json);
		if (parsed == null) throw new Error(`${endpoint}: unexpected response`);
		return parsed;
	}

	private async fetchMisskeyLists(
		target: OriginTarget,
		state: ListSyncState,
		cursors: { reactionSinceId: string | null; renoteSinceId: string | null },
		opts: { scope: ListScope; deadline: number; budget?: RequestBudget },
	): Promise<FetchedLists> {
		const host = target.host;
		const { deadline, budget } = opts;
		type Page<T> = { items: T[]; rawCount: number; firstId: string | null; lastId: string | null };

		/**
		 * 件数が 1 ページに満たないページは、ふつうは最後のページ。
		 * ただし 1 ページの件数を減らしているサーバーもありうるので、次のどちらかのときだけ最後とみなす
		 * （どちらでもなければ、空のページが返るまで 1 回余分に頼んで確かめる）。
		 * - 発信元の数（分かっている場合）だけ取れた
		 * - その相手が、前に 1 ページぶんを満たして返したことがある
		 */
		const isLastPage = (endpoint: string, pageRawCount: number, total: number, expectedTotal: number | null): boolean => {
			const key = `${host} ${endpoint}`;
			if (pageRawCount >= MISSKEY_PAGE_SIZE) {
				if (this.fullPageHosts.size > 5000) this.fullPageHosts.clear();
				this.fullPageHosts.add(key);
				return false;
			}
			return (expectedTotal != null && total >= expectedTotal) || this.fullPageHosts.has(key);
		};

		/** 新しい順に、最後までめくる（全部を取り直す） */
		const fetchAll = async <T>(endpoint: string, maxPages: number, expectedTotal: number | null, parse: (json: unknown) => Page<T> | null): Promise<FetchedList<T>> => {
			const items: T[] = [];
			let rawCount = 0;
			let newestId: string | null = null;
			let untilId: string | null = null;
			const done = (complete: boolean, interrupted = false): FetchedList<T> => ({ items, complete, interrupted, rawCount, newestId, incremental: false });

			for (let page = 0; page < maxPages; page++) {
				if (Date.now() > deadline || !takeRequest(budget)) return done(false, true);

				const parsed: Page<T> = await this.requestMisskeyPage(host, endpoint, {
					noteId: target.remoteId,
					limit: MISSKEY_PAGE_SIZE,
					...(untilId != null ? { untilId } : {}),
				}, parse);

				items.push(...parsed.items);
				rawCount += parsed.rawCount;
				newestId ??= parsed.firstId;
				if (parsed.rawCount === 0 || isLastPage(endpoint, parsed.rawCount, rawCount, expectedTotal)) return done(true);
				// ページ送りが進まない（untilId を見ない実装）なら、それ以上は取れない
				if (parsed.lastId == null || parsed.lastId === untilId) return done(parsed.rawCount < MISSKEY_PAGE_SIZE);
				untilId = parsed.lastId;
			}

			return done(false);
		};

		/**
		 * 前に見たものより新しい分だけを、古い順にめくる。
		 * 相手が sinceId を見ていない（前に見たものや、新しい順のページを返してくる）ときは null を返す（全部を取り直す）。
		 */
		const fetchSince = async <T>(endpoint: string, maxPages: number, sinceId: string, parse: (json: unknown) => Page<T> | null): Promise<FetchedList<T> | null> => {
			const items: T[] = [];
			let rawCount = 0;
			let cursor = sinceId;
			const done = (complete: boolean, interrupted = false): FetchedList<T> => ({ items, complete, interrupted, rawCount, newestId: cursor === sinceId ? null : cursor, incremental: true });

			for (let page = 0; page < maxPages; page++) {
				if (Date.now() > deadline || !takeRequest(budget)) return done(false, true);

				const parsed: Page<T> = await this.requestMisskeyPage(host, endpoint, {
					noteId: target.remoteId,
					limit: MISSKEY_PAGE_SIZE,
					sinceId: cursor,
				}, parse);

				if (parsed.rawCount === 0) return done(true);
				if (parsed.firstId == null || parsed.lastId == null
					|| compareOriginIds(parsed.firstId, cursor) <= 0
					|| compareOriginIds(parsed.lastId, parsed.firstId) < 0) return null;

				items.push(...parsed.items);
				rawCount += parsed.rawCount;
				cursor = parsed.lastId;
				if (parsed.rawCount < MISSKEY_PAGE_SIZE) return done(true);
			}

			return done(false);
		};

		const parseReactions = (json: unknown) => parseMisskeyReactionPage(json, host, this.selfHost);
		const parseRenotes = (json: unknown) => parseMisskeyRenotePage(json, host);

		const reactions = !opts.scope.reactions ? null
			: (cursors.reactionSinceId != null ? await fetchSince('notes/reactions', MAX_REACTION_PAGES, cursors.reactionSinceId, parseReactions) : null)
				?? await fetchAll('notes/reactions', MAX_REACTION_PAGES, state.reactionCount, parseReactions);
		const renotes = !opts.scope.renotes ? null
			: (cursors.renoteSinceId != null ? await fetchSince('notes/renotes', MAX_RENOTE_PAGES, cursors.renoteSinceId, parseRenotes) : null)
				?? await fetchAll('notes/renotes', MAX_RENOTE_PAGES, state.renoteCount, parseRenotes);

		return { reactions, renotes };
	}

	private async fetchMastodonLists(
		target: OriginTarget,
		state: ListSyncState,
		opts: { scope: ListScope; deadline: number; budget?: RequestBudget },
	): Promise<FetchedLists> {
		const host = target.host;
		const { deadline, budget } = opts;

		const empty = <T>(): FetchedList<T> => ({ items: [], complete: true, interrupted: false, rawCount: 0, newestId: null, incremental: false });

		const paginate = async <T>(kind: 'favourited_by' | 'reblogged_by' | 'emoji_reactioned_by', maxPages: number, parse: (json: unknown) => { items: T[]; rawCount: number } | null): Promise<FetchedList<T>> => {
			const items: T[] = [];
			let rawCount = 0;
			let url: string | null = `https://${host}/api/v1/statuses/${target.remoteId}/${kind}?limit=${MASTODON_PAGE_SIZE}`;
			const done = (complete: boolean, interrupted = false): FetchedList<T> => ({ items, complete, interrupted, rawCount, newestId: null, incremental: false });

			for (let page = 0; page < maxPages && url != null; page++) {
				if (Date.now() > deadline || !takeRequest(budget)) return done(false, true);

				const res: OriginResponse = await this.request(host, url);
				if (res.status === 401 || res.status === 403) throw new OriginRestrictedError(`${kind}: http ${res.status}`);
				if (res.status === 429) throw new OriginRateLimitedError(`${kind}: http 429`);
				if (res.status !== 200) throw new Error(`${kind}: http ${res.status}`);

				const parsed = parse(res.json);
				if (parsed == null) throw new Error(`${kind}: unexpected response`);

				items.push(...parsed.items);
				rawCount += parsed.rawCount;
				url = parsed.rawCount === 0 ? null : parseNextLink(res.link, host);
			}

			return done(url == null);
		};

		let reactions: FetchedList<OriginReactionItem> | null = null;
		if (opts.scope.reactions) {
			// 数が 0 と分かっている一覧は頼まない（お気に入りは ❤ として数えてある）
			const hasEmojiReactions = Object.keys(state.reactions).some(x => x !== '❤');
			const hasFavourites = (state.reactions['❤'] ?? 0) > 0;
			// fedibird・kmyblue の絵文字リアクション。同じ人がお気に入りもしていたら、絵文字の方を残す（先に並べる）
			const emojiReactions = hasEmojiReactions
				? await paginate('emoji_reactioned_by', MAX_REACTION_PAGES, json => parseMastodonEmojiReactionPage(json, host, this.selfHost))
				: empty<OriginReactionItem>();
			const favourites = hasFavourites
				? await paginate('favourited_by', MAX_REACTION_PAGES, json => parseMastodonAccountPage(json, host))
				: empty<OriginActor>();
			reactions = {
				// Mastodon のお気に入りは、連合で届くときと同じく ❤ として扱う
				items: [
					...emojiReactions.items,
					...favourites.items.map(x => ({ ...x, remoteId: null, reaction: '❤', reactedAt: null })),
				],
				complete: emojiReactions.complete && favourites.complete,
				interrupted: emojiReactions.interrupted || favourites.interrupted,
				rawCount: emojiReactions.rawCount + favourites.rawCount,
				newestId: null,
				incremental: false,
			};
		}

		let renotes: FetchedList<OriginRenoteItem> | null = null;
		if (opts.scope.renotes) {
			const reblogs = state.renoteCount == null || state.renoteCount > 0
				? await paginate('reblogged_by', MAX_RENOTE_PAGES, json => parseMastodonAccountPage(json, host))
				: empty<OriginActor>();
			renotes = {
				// 誰がブーストしたかしか分からない（ブーストそのものの URI も日時も答えてくれない）
				items: reblogs.items.map(x => ({ ...x, remoteUri: null, isQuote: false, renotedAt: null })),
				complete: reblogs.complete,
				interrupted: reblogs.interrupted,
				rawCount: reblogs.rawCount,
				newestId: null,
				incremental: false,
			};
		}

		return { reactions, renotes };
	}

	/** 一覧の取得を始めてよいか（開いた人ごと・発信元ごとに、1 時間あたりの回数を数える） */
	private async takeListSyncBudget(requesterId: string | null, originHost: string, trigger: NoteOriginListTrigger): Promise<boolean> {
		if (trigger !== 'open') {
			if (requesterId != null && !await this.takeHourlyBudget(`listSyncs:hover:user:${requesterId}`, MAX_HOVER_LIST_SYNCS_PER_USER_HOUR)) return false;
			if (!await this.takeHourlyBudget(`listSyncs:hover:origin:${originHost}`, MAX_HOVER_LIST_SYNCS_PER_ORIGIN_HOUR)) return false;
		} else if (requesterId != null && !await this.takeHourlyBudget(`listSyncs:user:${requesterId}`, MAX_LIST_SYNCS_PER_USER_HOUR)) {
			return false;
		}
		return await this.takeHourlyBudget(`listSyncs:origin:${originHost}`, MAX_LIST_SYNCS_PER_ORIGIN_HOUR);
	}

	/**
	 * 誰かが開いた・乗せたことで、発信元へ数を取りに行ってよいか（人ごと・発信元ごとに、1 時間あたりの回数を数える）。
	 * 取り直しの API は 1 人 1 時間 1200 回まで呼べるので、発信元への通信はそれより手前で止める。
	 */
	private async takeStatsBudget(requesterId: string | null, note: MiNote): Promise<boolean> {
		const host = detectOriginTarget(note.uri)?.host ?? note.userHost;
		if (host == null) return true;
		if (requesterId != null && !await this.takeHourlyBudget(`stats:user:${requesterId}`, MAX_ON_DEMAND_STATS_PER_USER_HOUR)) return false;
		return await this.takeHourlyBudget(`stats:origin:${host.toLowerCase()}`, MAX_ON_DEMAND_STATS_PER_ORIGIN_HOUR);
	}

	private async takeHourlyBudget(name: string, max: number): Promise<boolean> {
		const key = `noteOriginEngagement:${name}:${Math.floor(Date.now() / (1000 * 60 * 60))}`;
		const count = await this.redisClient.incr(key);
		if (count === 1) await this.redisClient.expire(key, 60 * 60 * 2);
		return count <= max;
	}

	//#endregion

	//#region 裏の定期取得（一覧・人・片付け）

	/**
	 * 誰が反応したかの一覧を、裏で取る。相手ごとに 1 件ずつ、頼みごとの数の上限の中で、人気の候補・反応の多い投稿から。
	 */
	private async sweepLists(run: NoteOriginSweepRun, deadline: number): Promise<void> {
		const threshold = this.meta.noteOriginEngagementListThreshold;
		if (threshold <= 0) return;

		const featured = await this.featuredService.getHanamiNotesRankingWithScores(SWEEP_LIST_FEATURED_POOL)
			.then(x => x.map(([noteId]) => noteId))
			.catch(() => [] as string[]);
		const candidates = await this.findListSweepCandidates(threshold, featured);
		run.lists.due = candidates.length;
		if (candidates.length === 0) return;

		// 数の取得で、断られた・頼みすぎと言われた・失敗した相手には、一覧も頼まない（この回の数の取得で外した相手も含める）
		const hostStates = await this.loadSweepHostStates();

		const byHost = new Map<string, ListSweepCandidate[]>();
		for (const candidate of candidates) {
			const key = candidate.target.host.toLowerCase();
			const list = byHost.get(key);
			if (list != null) list.push(candidate); else byHost.set(key, [candidate]);
		}

		const total: RequestBudget = { left: SWEEP_MAX_LIST_REQUESTS_PER_RUN, used: 0 };
		const groups = [...byHost.values()];
		let next = 0;
		const worker = async () => {
			while (next < groups.length) {
				const group = groups[next++];
				const host = group[0].target.host;
				const state = hostStates.get(host.toLowerCase());
				if (state != null && state.reason !== 'noBulk') continue;
				if (!await this.canFetchListsFrom(group[0].userHost, host)) continue;

				const perHost: RequestBudget = { left: SWEEP_MAX_LIST_REQUESTS_PER_HOST, used: 0, parent: total };
				let failures = 0;
				for (const item of group) {
					if (Date.now() > deadline || total.left <= 0) {
						run.lists.truncated = true;
						return;
					}
					// 途中で頼みごとの数が尽きると取り直しになるので、足りそうにない投稿は次の回に回す
					if (Math.min(perHost.left, total.left) < item.estimatedRequests) {
						run.lists.truncated = true;
						continue;
					}

					const token = await this.acquireListLock(item.noteId);
					// 誰かが開いて、いま取っているところ
					if (token == null) continue;
					await this.noteOriginEngagementsRepository.update({ noteId: item.noteId }, { listStatus: 'syncing' });

					const result = await this.syncLists({ id: item.noteId, uri: item.uri }, item.target, token, item.state, {
						scope: { reactions: true, renotes: item.wantRenotes },
						deadline,
						budget: perHost,
					});
					if (result.ok) {
						run.lists.synced++;
						run.lists.rows += result.rows;
						failures = 0;
					} else {
						run.lists.failed++;
						failures++;
					}

					// 頼みすぎ・断られた相手の印は、syncLists が付けている
					if (result.rateLimited || result.restricted || failures >= SWEEP_LIST_FAILURES_PER_HOST) break;
				}
			}
		};
		try {
			await Promise.all(Array.from({ length: SWEEP_HOST_CONCURRENCY }, worker));
		} finally {
			run.lists.requests = total.used;
		}
	}

	/**
	 * 誰が反応したかの一覧を、その相手へ取りに行ってよいか。裏の定期取得でも、誰かが開いた・乗せたときでも確かめる。
	 * 信用しないサーバー・連合を止めている相手（連合なし・許可していない・ブロック）・凍結した相手・
	 * 未ログインを断る相手・一覧を休んでいる相手には、取りに行かない。
	 */
	private async canFetchListsFrom(userHost: string, host: string): Promise<boolean> {
		if (this.isHostIgnored(userHost) || !this.utilityService.isFederationAllowedHost(host) || this.isHostRestricted(host) || this.isListPaused(host)) return false;
		const instance = await this.federatedInstanceService.fetch(host).catch(() => null);
		return instance == null || instance.suspensionState === 'none';
	}

	/**
	 * 「頼みすぎ」と言われて休んでいる相手か。Redis の印を見るので、ほかのプロセスが言われた分も分かる
	 * （API のプロセスが複数あっても、それぞれが言われるまで頼み続けない）。
	 */
	private async isRateLimitedHost(host: string): Promise<boolean> {
		const raw = await this.redisClient.hget(SWEEP_HOSTS_KEY, host.toLowerCase()).catch(() => null);
		if (raw == null) return false;
		try {
			const state = JSON.parse(raw) as { reason: NoteOriginSweepHostReason; until: number };
			return state.reason === 'rateLimited' && state.until > Date.now();
		} catch {
			return false;
		}
	}

	/**
	 * 裏で一覧を取る投稿を選ぶ。
	 * - 数を取れている、1 週間以内の投稿で、発信元の反応がしきい値以上か、はなみTL の人気の候補に入っているもの
	 * - まだ一覧を取っていない／一覧を取ったときより発信元のリアクションが増えた／前の取得が失敗して間が空いた
	 * 人気の候補を先に、その中では発信元のリアクションの多い順。
	 *
	 * リノートの一覧は、リノートがあると分かっている投稿（発信元の数が分かっている・こちらにリノートが届いている）だけ取る。
	 * Misskey 系はリノートの数をまとめては答えず、一覧の返事も 1 件ごとに重い（投稿まるごと）ので、手がかりの無い投稿では頼まない。
	 */
	private async findListSweepCandidates(threshold: number, featuredNoteIds: string[]): Promise<ListSweepCandidate[]> {
		const now = Date.now();
		const rows: (ListSyncState & {
			noteId: string; uri: string; userHost: string; featured: boolean; wantRenotes: boolean;
		})[] = await this.db.query(`
			SELECT e."noteId", n."uri", n."userHost", e."fetchedAt", e."reactions", e."reactionCount", e."renoteCount",
				e."listReactionCount", e."reactionListCursor", e."renoteListCursor", e."reactionListComplete", e."renoteListComplete",
				(e."noteId" = ANY($3::varchar[])) AS "featured",
				(n."renoteCount" > 0 OR COALESCE(e."renoteCount", 0) > 0) AS "wantRenotes"
			FROM "note_origin_engagement" e
			INNER JOIN "note" n ON n."id" = e."noteId"
			WHERE e."noteId" > $1
				AND e."status" = 'ok'
				AND n."userHost" IS NOT NULL
				AND n."uri" IS NOT NULL
				AND n."visibility" IN ('public', 'home')
				AND n."localOnly" = FALSE
				AND COALESCE(e."reactionCount", 0) + COALESCE(e."renoteCount", 0) > 0
				AND (COALESCE(e."reactionCount", 0) + COALESCE(e."renoteCount", 0) >= $2 OR e."noteId" = ANY($3::varchar[]))
				AND (
					e."listStatus" = 'none'
					OR (e."listStatus" = 'done' AND COALESCE(e."reactionCount", 0) > COALESCE(e."listReactionCount", 0))
					OR (e."listStatus" IN ('error', 'syncing') AND (e."listSyncedAt" IS NULL OR e."listSyncedAt" < $4))
				)
			ORDER BY (e."noteId" = ANY($3::varchar[])) DESC, COALESCE(e."reactionCount", 0) DESC, e."noteId" DESC
			LIMIT $5
		`, [this.idService.gen(now - noteOriginListSweepMaxAge(this.meta.noteOriginEngagementListRetentionDays)), threshold, featuredNoteIds, new Date(now - SWEEP_LIST_ERROR_RETRY), SWEEP_LIST_MAX_CANDIDATES]);

		const result: ListSweepCandidate[] = [];
		for (const row of rows) {
			const target = detectOriginTarget(row.uri);
			if (target == null || normalizeOriginHost(target.host) !== normalizeOriginHost(row.userHost)) continue;

			// 一覧を取るのに要りそうな頼みごとの数（続きだけを取り足せるなら、増えた分のページだけ）
			const pageSize = target.route === 'misskey-api' ? MISSKEY_PAGE_SIZE : MASTODON_PAGE_SIZE;
			const reactionCount = row.reactionCount ?? 0;
			const incremental = target.route === 'misskey-api' && row.reactionListCursor != null
				&& (row.listReactionCount ?? 0) >= MISSKEY_PAGE_SIZE && reactionCount >= (row.listReactionCount ?? 0);
			const reactionRequests = Math.min(MAX_REACTION_PAGES, Math.floor((incremental ? reactionCount - (row.listReactionCount ?? 0) : reactionCount) / pageSize) + 2);
			const renoteRequests = row.wantRenotes ? Math.min(MAX_RENOTE_PAGES, Math.floor((row.renoteCount ?? 0) / pageSize) + 2) : 0;

			result.push({
				noteId: row.noteId,
				uri: row.uri,
				userHost: row.userHost,
				target,
				featured: row.featured,
				wantRenotes: row.wantRenotes,
				estimatedRequests: reactionRequests + renoteRequests,
				state: {
					fetchedAt: new Date(row.fetchedAt),
					reactions: row.reactions,
					reactionCount: row.reactionCount,
					renoteCount: row.renoteCount,
					listReactionCount: row.listReactionCount,
					reactionListCursor: row.reactionListCursor,
					renoteListCursor: row.renoteListCursor,
					reactionListComplete: row.reactionListComplete,
					renoteListComplete: row.renoteListComplete,
				},
			});
		}
		return result;
	}

	/**
	 * 一覧の行に人を結び付ける。もう登録されている人（後から連合で来た人も含む）を名前とサーバー名で結び付け、
	 * 知らない人は、多くの一覧に出てくる人から、1 日の上限の範囲で登録する。
	 */
	private async sweepPeople(run: NoteOriginSweepRun, deadline: number): Promise<void> {
		run.people.linked = await this.noteOriginActorService.linkKnownUsers({ sinceNoteId: this.noteOriginActorService.backgroundSinceNoteId() });

		const cap = this.meta.noteOriginEngagementDailyNewUsers;
		if (cap <= 0) return;

		const summary = await this.noteOriginActorService.resolvePending({
			maxActors: Math.max(SWEEP_RESOLVE_MIN_PER_RUN, Math.ceil(cap / 24)),
			deadline,
			background: true,
		});
		run.people.attempted = summary.attempted;
		run.people.registered = summary.registered;
		run.people.failed = Object.values(summary.failed).reduce((a, b) => a + b, 0);
		run.people.capReached = summary.capReached;
		run.people.linked += summary.linkedRows;
	}

	/**
	 * 残す日数（サーバー設定）を過ぎた投稿の一覧を消す。数（note."originCounts"）は残る。開けば一覧は取り直される。
	 */
	private async expireOldLists(run: NoteOriginSweepRun): Promise<void> {
		const days = this.meta.noteOriginEngagementListRetentionDays;
		if (days <= 0) return;

		const rows: { noteId: string }[] = await this.db.query(`
			SELECT "noteId" FROM "note_origin_engagement"
			WHERE "noteId" < $1 AND "listStatus" <> 'none'
			ORDER BY "noteId" ASC
			LIMIT $2
		`, [this.idService.gen(Date.now() - days * 1000 * 60 * 60 * 24), SWEEP_LIST_EXPIRE_BATCH]);
		if (rows.length === 0) return;

		const noteIds = rows.map(x => x.noteId);
		await this.db.transaction(async manager => {
			await manager.delete(this.noteOriginReactionsRepository.target, { noteId: In(noteIds) });
			await manager.delete(this.noteOriginRenotesRepository.target, { noteId: In(noteIds) });
			await manager.update(this.noteOriginEngagementsRepository.target, { noteId: In(noteIds) }, {
				listStatus: 'none',
				listSyncedAt: null,
				renoteListSyncedAt: null,
				reactionListComplete: false,
				renoteListComplete: false,
				unresolvedUserCount: 0,
				listReactionCount: null,
				reactionListCursor: null,
				renoteListCursor: null,
			});
		});
		run.expiredLists = noteIds.length;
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
		const promise = this.requestOnce(host, url, body);
		// 管理 API で様子を見られるよう、頼みごとの数と失敗を数える
		void promise.then(
			res => this.metricsService.add({ originRequests: 1, originFailed: res.status === 200 ? 0 : 1 }),
			() => this.metricsService.add({ originRequests: 1, originFailed: 1 }),
		);
		return promise;
	}

	private requestOnce(host: string, url: string, body?: Record<string, unknown>): Promise<OriginResponse> {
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
			list: { status: 'none', syncedAt: null, reactionComplete: false, renoteComplete: false, unresolvedUserCount: 0, resolving: false },
		};
	}

	private toView(row: MiNoteOriginEngagement, listStatus: NoteOriginEngagementListStatus, people: { unresolvedUserCount: number; resolving: boolean }): NoteOriginEngagementView {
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
				unresolvedUserCount: people.unresolvedUserCount,
				resolving: people.resolving,
			},
		};
	}
}
