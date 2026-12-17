/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { resolveHanamiTuning, normalizeHanamiTuning, hanamiDriftLevel, getAvailableHanamiAxes, hanamiTuningScore, type HanamiTuningProfile, type ResolvedHanamiTuning } from '@/core/hanami/HanamiTuning.js';
import { HANAMI_TUNING_COUNTS_SQL, computeHanamiDriftFactors, type HanamiTuningCounts } from '@/core/hanami/HanamiTuningSuggestion.js';
import { DataSource, type QueryRunner } from 'typeorm';
import { Inject, Injectable, Optional } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import Logger from '@/logger.js';
import { bindThis } from '@/decorators.js';
import type { NotesRepository } from '@/models/_.js';
import type { MiUser, MiLocalUser } from '@/models/User.js';
import type { MiMeta } from '@/models/Meta.js';
import type { MiUserProfile } from '@/models/UserProfile.js';
import type { Packed } from '@/misc/json-schema.js';
import { FeaturedService } from '@/core/FeaturedService.js';
import { CacheService } from '@/core/CacheService.js';
import { IdService } from '@/core/IdService.js';
import { HanamiTrendService } from '@/core/hanami/HanamiTrendService.js';
import { HanamiUserRecommendationService } from '@/core/hanami/HanamiUserRecommendationService.js';
import { HanamiForYouBatchService } from '@/core/hanami/HanamiForYouBatchService.js';
import { TASTE_EMBED_MODEL, TASTE_MATCH_WINDOW_MS } from '@/core/hanami/HanamiTasteClusterBatchService.js';
import {
	HANAMI_TASTE_MATCH_KEY_PREFIX,
	HANAMI_TASTE_MATCH_META_KEY_PREFIX,
	HANAMI_FORYOU_ACTIVE_KEY_PREFIX,
	HANAMI_FORYOU_ACTIVE_TTL_SEC,
	HANAMI_SERVED_KEY_PREFIX,
	HANAMI_SEEN_KEY_PREFIX,
} from '@/core/hanami/HanamiForYouKeys.js';
import { HanamiForYouProvenanceService } from '@/core/hanami/HanamiForYouProvenanceService.js';
import { HanamiForYouSafetyService } from '@/core/hanami/HanamiForYouSafetyService.js';
import {
	HANAMI_GENERATION_CANDIDATE_LIMIT,
	HanamiRecommendationService as HanamiGenerationRecommendationService,
	type HanamiDurableServedSeen,
} from '@/core/hanami/HanamiRecommendationService.js';
import type {
	HanamiPersonalFeedCandidate,
	HanamiPersonalFeedComputationInput,
} from '@/core/hanami/HanamiUserFeedContracts.js';
import { HanamiRecommendationService } from '@/core/HanamiRecommendationService.js';
import {
	hanamiInterleave,
	hanamiAxisOrder,
	HANAMI_FOR_YOU_AXES,
	type HanamiAxis,
	type HanamiConfidence,
	type ForYouCandidate,
} from '@/core/hanami/HanamiForYouInterleave.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// confidence 閾値（§10）。
const CONFIDENCE_HIGH_ENGAGEMENT = 50;
const CONFIDENCE_LOW_ENGAGEMENT = 5;

// 候補窓（§10）。
const NEIGHBOR_TRENDING_WINDOW_MS = 48 * 60 * 60 * 1000;
/**
 * はなみTL に出す投稿の古さの上限（どの種類でも）。見逃しの対象期間と同じ 7 日。
 * 近くで話題は「近い人が 48 時間以内に反応した投稿」で投稿そのものの古さを見ておらず、友達の友達は 365 日前まで
 * 対象にしていたので、何か月も前の投稿が流れてくることがあった。
 */
export const HANAMI_TL_NOTE_MAX_AGE_MS = 7 * DAY_MS;
const CATCHUP_WINDOW_MS = 7 * DAY_MS; // §14-D8 = 7d 固定

// 候補プールサイズ（§10。safety filter で多く落ちる前提の余裕）。
const GLOBAL_POPULAR_POOL = 200;
const EXPLORATION_POOL = 500;
const TRENDING_POOL = 200;
const FOF_POOL = 200;
const NEIGHBOR_NOTE_POOL = 250;
const CATCHUP_NOTE_POOL = 250;
/**
 * 見逃しの候補に残す、作者 1 人あたりの投稿数（反応の多い順）。
 * 絞らずに関係の近さで並べると、よく投稿する近い人 5〜6 人の投稿だけで候補が埋まり、作者の上限に当たって出せる件数が減る。
 * 絞らずに反応数で切ると（以前の作り）、フォローの多い人は反応の多いアカウントの投稿で埋まり、近い人の投稿が落ちる。
 */
const CATCHUP_NOTES_PER_AUTHOR = 6;
/** 見逃しの点数 = (関係の近さ + この値) × (この値 + 反応数 ÷ 最大の反応数)。関係値の無いフォロー中の人も 0 にはしない。 */
const CATCHUP_RELATION_FLOOR = 0.3;
const CATCHUP_REACTION_FLOOR = 0.5;

// reactionSimilar（興味マッチ新着）: バッチ事前計算 zset（24h窓・cos≥τ）の取り出し。
// zset score = cos×鮮度（バッチ側で焼き込み済み・毎10分更新）。人気条件なし＝埋もれた投稿でも内容が興味に合えば出る。
const TASTE_MATCH_POOL = 300;
// 個人の生成で、個人の軸（fof / neighborTrending / reactionSimilar / catchup）から集める候補の最大数。
// 共通候補の上限と足して HANAMI_GENERATION_CANDIDATE_LIMIT を超えないことをテストで確かめる。
export const HANAMI_PERSONAL_GENERATION_POOL_MAX = FOF_POOL + NEIGHBOR_NOTE_POOL + TASTE_MATCH_POOL + CATCHUP_NOTE_POOL;
const TASTE_RECENT_SHARE_MAX = 0.5;
const TASTE_HEAT_SAT = 12;
const TASTE_HEAT_BETA = 2.0;
const TOP_RELATION_OTHERS = 100;
// 近くで話題（neighborTrending）の「近い人」。ALS の近傍・フォロー中・関係値の上位を合わせる。
// 人数の上限は NEIGHBOR_CIRCLE_MAX 人。関係値の上位（最大 TOP_RELATION_OTHERS 人）→ ALS の近傍
// （最大 NEIGHBOR_ALS_MAX 人）→ フォロー中（新しくフォローした順）の順に詰め、上限に達したら残りは入れない。
// フォローが数千人いても SQL に渡す配列はこの人数で止まる。
const NEIGHBOR_ALS_MAX = 100;
const NEIGHBOR_CIRCLE_MAX = 1500;
// 1 人あたり数える 48 時間以内のリアクションの上限（新しい順）。大量に反応する人が 1 人で問い合わせを重くしないため。
const NEIGHBOR_REACTIONS_PER_PERSON = 500;
const DB_GLOBAL_FALLBACK_WINDOW_MS = 30 * DAY_MS;
const DB_GLOBAL_FALLBACK_SAMPLE = 5000;

const ALS_RUN_KIND = 'als';

// popular軸のサーブ時パーソナライズ強度: score ×= (1 + β·affinity)。
// β=0.5 で top20 のうち約4件が「自分好みの人気投稿」に入れ替わる（実測シミュレーション）。
// ALS author factor は人気候補作者をほぼ100%被覆する（MiniLM埋め込みの被覆1%と対照的）。
const POPULAR_AFFINITY_BETA = 0.5;

// taste-clustered popular（hanami-taste-cluster-spec v0.9 §2）。
// 候補をユーザーの好みクラスタに割り当て、クラスタ別%枠の重み付き抽選で並べる（スコア/max合成はしない）。
const TASTE_TAU_ASSIGN = 0.30; // 弱一致がクラスタ枠を食わないよう v0.9 で強める。
const TASTE_GENERAL_SHARE = 0.10; // 非パーソナル枠の固定比率。serendipity は exploration に寄せる v0.9 設定。
const TASTE_SOFTMAX_TEMP = 0.7; // クラスタ内抽選の温度（上位固定を避ける）
const TASTE_COS_NORM_BASE = 0.15;
const TASTE_COS_NORM_RANGE = 0.35;
const TASTE_COS_NORM_FLOOR = 0.1;
const TASTE_COS_NORM_CEIL = 1.5;
const TASTE_COS_NORM_MISSING = 0.25;

// メディア嗜好のオッズ比較正（2026-07-06 実測）: 配信のメディア比率をユーザーの反応実績
// （aux.mediaReactionRate）へ収束させる。odds = (r/(1-r)) / (p/(1-p))（r=ユーザーのメディア反応率,
// p=候補プールのメディア比率）をメディア候補の抽選重みに乗算する。
// バケツ内抽選とバケツ選択の両段に掛けるのが要点: 片段だけだとメディア過多バケツ（絵のキャプションが
// 文体クラスタに誤マッチして溜まる）が share ごと絵を吐き続け 31% で下げ止まる。両段で 9% まで収束
//（nanasina 実測 r=3.9%・プール p=70% のダンプ再現。メディア好き r=0.9 側は 84% と対称に動く）。
const TASTE_MEDIA_RATE_MIN = 0.02; // r/p のクランプ（0/1 で odds が発散しないように）
const TASTE_MEDIA_RATE_MAX = 0.98;
const TASTE_MEDIA_ODDS_MIN = 0.01;
const TASTE_MEDIA_ODDS_MAX = 50;

// MiniLM taste 再ランク＋aux boost（§5/§6/§14-D7。弱め＝タイブレーク程度）。
const FORYOU_EMBEDDING_MODEL = 'paraphrase-multilingual-MiniLM-L12-v2';
const TASTE_RERANK_WEIGHT_BY_AXIS: Partial<Record<HanamiAxis, number>> = {
	// globalPopular は taste cluster 枠（applyTasteClusterOrdering）が担うため対象外。
	// 単一centroidのスカラー加点は「密クラスタ優遇」の再導入になり、クラスタ別%枠を壊す（§8）。
	trending: 0.3,
	fof: 0.45,
};
const AUX_PEAK_HOURS = 6; // active_hour_hist 上位 N 時間を「夜型ピーク」とみなす
const AUX_HOUR_BOOST = 0.1;
const AUX_MEDIA_DISCOUNT = 0.15;
const AUX_TEXT_HEAVY_THRESHOLD = 0.2; // mediaReactionRate がこれ未満 = text 偏重

// 既出のソフト減点（軸内スコアへ乗算）。除外ではないので必ず再登場する。served=直近ほど深く沈める。
const SERVED_SCORE_PENALTY = 0.5;
const SEEN_SCORE_PENALTY = 0.7;
const SERVED_TTL_MS = 30 * 60 * 1000;
const SEEN_TTL_MS = 7 * DAY_MS;

const SOCIAL_WINDOW_MS = 24 * 60 * 60 * 1000;
const SOCIAL_CIRCLE_MAX = 2000;
const SOCIAL_MIN = 1;

type ReasonBucket = 'cluster' | 'recent';
type ReasonMeta = { source: HanamiAxis; sources: HanamiAxis[]; term?: string; clusterId?: number; bucket?: ReasonBucket };
type ForYouCandidateWithReason = ForYouCandidate & { bucket?: ReasonBucket };
type ClusterLotteryBucket = number | 'general' | 'r';
type ClusterLotteryItem = { cand: ForYouCandidateWithReason; clusterId?: number; bucket?: ReasonBucket; bestCos?: number | null; cosNorm?: number };
type TasteMatchMeta = { totalHeat: number; heatOf: Map<number, number>; hasRecentVec: boolean };

export type HanamiPersonalFeedCandidatePreparation = {
	readonly confidence: HanamiConfidence;
	readonly tuning: ResolvedHanamiTuning;
	readonly candidates: readonly HanamiPersonalFeedCandidate[];
};

export type HanamiPersonalFeedGenerationContext = HanamiPersonalFeedComputationInput & {
	readonly queryRunner: QueryRunner;
};

// UI 表示用の理由ラベル。provenance と同じ7軸名を返し、設定画面と表示理由を一致させる。
const AXIS_TO_UI_REASON: Record<HanamiAxis, string> = {
	globalPopular: 'globalPopular',
	exploration: 'exploration',
	trending: 'trending',
	reactionSimilar: 'reactionSimilar',
	neighborTrending: 'neighborTrending',
	catchup: 'catchup',
	fof: 'fof',
};

/**
 * 近くで話題の「近い人」と重みを決める（本人は入れない）。
 * - 関係値の上位: 1 + relScore / 最大の relScore（1〜2。最大が 0 以下なら 1）
 * - ALS の近傍・フォロー中: 1
 * 同じ人が複数に入るときは重みの大きいほう。詰める順と上限は NEIGHBOR_CIRCLE_MAX のコメントのとおり。
 */
export function buildHanamiNeighborCircle(opts: {
	meId: string;
	relations: readonly { id: string; relScore: number }[];
	alsNeighborIds: readonly string[];
	followeeIds: readonly string[];
	max?: number;
}): Map<string, number> {
	const max = opts.max ?? NEIGHBOR_CIRCLE_MAX;
	const circle = new Map<string, number>();
	const add = (id: string, weight: number): void => {
		if (id === opts.meId) return;
		const current = circle.get(id);
		if (current !== undefined) {
			if (weight > current) circle.set(id, weight);
			return;
		}
		if (circle.size >= max) return;
		circle.set(id, weight);
	};
	const relations = opts.relations.filter(relation => relation.id !== opts.meId);
	const maxRel = Math.max(0, ...relations.map(relation => Number(relation.relScore)).filter(Number.isFinite));
	for (const relation of relations) {
		const relScore = Number(relation.relScore);
		const ratio = maxRel > 0 && Number.isFinite(relScore) ? Math.min(1, Math.max(0, relScore / maxRel)) : 0;
		add(relation.id, 1 + ratio);
	}
	for (const id of opts.alsNeighborIds) add(id, 1);
	for (const id of opts.followeeIds) add(id, 1);
	return circle;
}

export function refreshHanamiForYouActiveMarker(redisClient: Redis.Redis, userId: MiUser['id']): void {
	redisClient.set(HANAMI_FORYOU_ACTIVE_KEY_PREFIX + userId, '1', 'EX', HANAMI_FORYOU_ACTIVE_TTL_SEC).catch(() => { /* 次回ページで再試行 */ });
}

/**
 * はなみTL For You-only サービング（canonical spec §3–§6/§9）。
 *
 * confidence(§10) → 7軸候補生成(§4/§5) → quota interleave(§6.1) → safety pack → served/provenance 記録。
 * ホームTLは混ぜない（§9。home は notes/timeline の責務）。学習・重い計算はバッチ。サーブは事前計算の取り出し＋quota併合のみ。
 *
 * バッチ出力（ALS factor/rec/neighbor・relation）が未生成でも confidence=none で globalPopular/trending/fof/exploration が動く（cold-start）。
 */
@Injectable()
export class HanamiForYouService {
	private readonly logger = new Logger('hanami');
	constructor(
		@Inject(DI.db)
		private db: DataSource,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.redis)
		private redisClient: Redis.Redis,

		@Inject(DI.notesRepository)
		private notesRepository: NotesRepository,

		private featuredService: FeaturedService,
		private cacheService: CacheService,
		private idService: IdService,
		private hanamiTrendService: HanamiTrendService,
		private hanamiUserRecommendationService: HanamiUserRecommendationService,
		private hanamiForYouBatchService: HanamiForYouBatchService,
		private hanamiForYouProvenanceService: HanamiForYouProvenanceService,
		private hanamiForYouSafetyService: HanamiForYouSafetyService,
		private hanamiRecommendationService: HanamiRecommendationService,

		@Optional()
		private hanamiGenerationRecommendationService?: HanamiGenerationRecommendationService,
	) {
	}

	private throwIfGenerationAborted(signal: AbortSignal): void {
		if (!signal.aborted) return;
		if (signal.reason !== undefined) throw signal.reason;
		const error = new Error('The operation was aborted');
		error.name = 'AbortError';
		throw error;
	}

	private async generationBoundary<T>(input: HanamiPersonalFeedGenerationContext | undefined, operation: () => Promise<T>): Promise<T> {
		if (input == null) return await operation();
		this.throwIfGenerationAborted(input.signal);
		const promise = Promise.resolve().then(operation);
		const result = await new Promise<T>((resolve, reject) => {
			let settled = false;
			const finish = (callback: () => void): void => {
				if (settled) return;
				settled = true;
				input.signal.removeEventListener('abort', onAbort);
				callback();
			};
			const onAbort = (): void => finish(() => reject(input.signal.reason));
			input.signal.addEventListener('abort', onAbort, { once: true });
			void promise.then(
				value => input.signal.aborted ? onAbort() : finish(() => resolve(value)),
				error => input.signal.aborted ? onAbort() : finish(() => reject(error)),
			);
			if (input.signal.aborted) onAbort();
		});
		this.throwIfGenerationAborted(input.signal);
		return result;
	}

	private generationNow(input?: HanamiPersonalFeedGenerationContext): number {
		return input == null ? Date.now() : Date.parse(input.generatedAt);
	}

	/** 投稿の時刻（ID から読む）。読めない ID は null。 */
	private noteTime(noteId: string): number | null {
		try {
			const at = this.idService.parse(noteId).date.getTime();
			return Number.isFinite(at) ? at : null;
		} catch {
			return null;
		}
	}

	private async generationDbQuery<T extends unknown[] = unknown[]>(generation: HanamiPersonalFeedGenerationContext | undefined, sql: string, parameters: unknown[] = []): Promise<T> {
		return await this.generationBoundary(generation, async () => (
			generation == null
				? await this.db.query(sql, parameters) as T
				: await generation.queryRunner.query(sql, parameters) as T
		));
	}

	/**
	 * 調整を量に直す。おまかせ・方向だけ決める のときは、直近 14 日の反応から種類ごとの倍率を出して、決まった幅の中で寄せる。
	 * おすすめから調整・すべて自分で は自動では動かさないので、集計も読まない。
	 */
	private async resolveTuningWithDrift(userId: string, profile: HanamiTuningProfile, generation?: HanamiPersonalFeedGenerationContext): Promise<ResolvedHanamiTuning> {
		const axisConfig = this.meta.hanamiRecommendationAxisConfig;
		if (hanamiDriftLevel(normalizeHanamiTuning(profile, axisConfig)) == null) return resolveHanamiTuning(profile, axisConfig);
		const rows = await this.generationDbQuery<HanamiTuningCounts[]>(generation, HANAMI_TUNING_COUNTS_SQL, [userId, getAvailableHanamiAxes(axisConfig)]);
		return resolveHanamiTuning(profile, axisConfig, computeHanamiDriftFactors(rows));
	}

	// ───────────────────────── エントリポイント ─────────────────────────

	/**
	 * For You ページ（ranked, home を混ぜない）。limit 件返す。
	 * 既出（served/seen）は除外せず軸内スコアを弱く減点（沈むが再登場）。§9
	 */
	@bindThis
	public async getForYouPage(me: MiLocalUser, opts: { limit: number; withFiles: boolean }): Promise<Packed<'Note'>[]> {
		// はなみTL ON/OFF（既存設定を退避操作に使う。For You 独自 kill switch は持たない＝§2）。
		const profile = await this.cacheService.userProfileCache.fetch(me.id);
		if (!profile.hanamiRecommendationEnabled) return [];
		const showReason = profile.hanamiShowRecommendationReason;
		const tuning = await this.resolveTuningWithDrift(me.id, profile);
		const amounts = tuning.amounts;
		if (![...amounts.values()].some(amount => amount > 0)) return [];

		// taste match バッチの対象ゲート用アクティブマーカー（fire-and-forget。served は TTL30分なので流用しない）。
		refreshHanamiForYouActiveMarker(this.redisClient, me.id);

		const followings = await this.cacheService.userFollowingsCache.fetch(me.id);
		const followeeIds = Object.keys(followings);

		const alsRunId = await this.hanamiForYouBatchService.getLatestReadyRunId(ALS_RUN_KIND);
		const confidence = await this.computeConfidence(me.id, followeeIds.length > 0, alsRunId);

		// 既出（served/seen）は「除外」ではなく軸内スコアの弱い減点＝沈むが再登場（人気は再キュー）。§6/§9
		const { served, seen } = await this.hanamiRecommendationService.getServedSeenForExclusion(me.id);

		const axisCandidates = await this.gatherCandidates(me.id, confidence, alsRunId, followeeIds, opts.withFiles, amounts, served, seen);
		await this.resolveAuthors(axisCandidates);
		// 前段除外: noteベースのグローバル安全＋ユーザーのメディア設定を interleave の前で候補から除く。
		// 除外で空いた枠は interleave が他候補で埋め直す＝hideSensitive でもページが痩せない。
		await this.pruneGloballyUnsafe(me, axisCandidates, opts.withFiles);
		// MiniLM taste 再ランク＋aux 弱 boost（§5/§6/§14-D7）。データ（centroid/aux）が無ければ no-op（cold-start）。
		await this.applyTasteAndBoost(me.id, axisCandidates);
		// 既出のソフト減点を軸内スコアへ乗算（tier ゲートは廃止＝決定論・痩せない）。
		this.applyRecencyPenalty(axisCandidates, served, seen);

		await this.applyTuningWeights(me.id, axisCandidates, tuning);
		const interleaved = hanamiInterleave({ confidence, limit: opts.limit, axisCandidates, amounts });
		if (interleaved.length === 0) return [];

		// source=枠を消費した軸 / sources=全寄与軸（§6.1-2）。
		const sourceCandidateOf = new Map<string, ForYouCandidateWithReason>();
		for (const [axis, candidates] of axisCandidates) {
			for (const candidate of candidates as ForYouCandidateWithReason[]) sourceCandidateOf.set(`${axis}\t${candidate.noteId}`, candidate);
		}
		const reasonOf = new Map<string, ReasonMeta>(interleaved.map(c => {
			const sourceCandidate = sourceCandidateOf.get(`${c.source}\t${c.noteId}`);
			const bucket = sourceCandidate?.bucket ?? (((c.source === 'globalPopular' || c.source === 'reactionSimilar') && c.clusterId != null) ? 'cluster' : undefined);
			return [c.noteId, { source: c.source, sources: c.sources, term: c.term, clusterId: c.clusterId, bucket }];
		}));
		// safety filter（§8 中央化）。interleave 順で取得・安全化し limit まで backfill。
		const notes = await this.hanamiForYouSafetyService.filterAndPack(interleaved.map(c => c.noteId), opts.limit, me, opts.withFiles);
		if (notes.length === 0) return [];

		this.markMeta(notes, reasonOf, showReason);
		await this.recordServed(me.id, notes, reasonOf);

		return notes;
	}

	/**
	 * Generation-only candidate acquisition. Common-backed axes are supplied by
	 * the caller from one pinned ready generation; this method never invokes
	 * Featured or trend recomputation and never performs serving side effects.
	 */
	@bindThis
	public async gatherPersonalFeedCandidates(
		input: HanamiPersonalFeedGenerationContext,
		commonCandidates: readonly HanamiPersonalFeedCandidate[],
	): Promise<HanamiPersonalFeedCandidatePreparation> {
		this.throwIfGenerationAborted(input.signal);
		const profiles = await this.generationDbQuery<Array<Pick<MiUserProfile, 'hanamiRecommendationEnabled' | 'hanamiRecommendationAxes' | 'hanamiTuning'>>>(input, `
			SELECT p."hanamiRecommendationEnabled", p."hanamiRecommendationAxes", p."hanamiTuning"
			FROM "user_profile" p
			WHERE p."userId" = $1
			LIMIT 1
		`, [input.userId]);
		const profile = profiles[0];
		if (profile == null) throw new Error(`Hanami personal-generation profile is missing for user ${input.userId}`);
		const tuning = await this.resolveTuningWithDrift(input.userId, profile, input);
		const amounts = tuning.amounts;
		if (!profile.hanamiRecommendationEnabled || ![...amounts.values()].some(amount => amount > 0)) {
			return { confidence: 'none', tuning, candidates: Object.freeze([]) };
		}

		const hasFollowing = await this.exists(
			`SELECT 1 FROM following WHERE "followerId" = $1 LIMIT 1`,
			[input.userId],
			input,
		);
		const alsRunId = await this.getGenerationLatestReadyRunId(input);
		const confidence = await this.computeConfidence(input.userId, hasFollowing, alsRunId, input);
		const axisCandidates = await this.gatherGenerationCandidates(input, confidence, alsRunId, amounts, commonCandidates);

		const oldestAllowed = this.generationNow(input) - HANAMI_TL_NOTE_MAX_AGE_MS;
		const candidates: HanamiPersonalFeedCandidate[] = [];
		for (const axis of hanamiAxisOrder(confidence)) {
			for (const candidate of axisCandidates.get(axis) ?? []) {
				if (candidate.userId == null || !Number.isFinite(candidate.score)) continue;
				// 古すぎる投稿は、どの種類から来ても出さない。
				const postedAt = this.noteTime(candidate.noteId);
				if (postedAt != null && postedAt < oldestAllowed) continue;
				candidates.push({
					noteId: candidate.noteId,
					authorId: candidate.userId,
					axis,
					origin: axis === 'globalPopular' || axis === 'trending' || axis === 'exploration'
						? 'commonCandidate'
						: 'personalCandidate',
					score: candidate.score,
					...(candidate.term !== undefined ? { term: candidate.term } : {}),
					...(candidate.socialCount !== undefined ? { socialCount: candidate.socialCount } : {}),
					...(candidate.clusterId !== undefined ? { clusterId: candidate.clusterId } : {}),
					...((candidate as ForYouCandidateWithReason).bucket !== undefined ? { bucket: (candidate as ForYouCandidateWithReason).bucket } : {}),
				});
			}
		}
		this.throwIfGenerationAborted(input.signal);
		return { confidence, tuning, candidates: Object.freeze(candidates) };
	}

	/** Applies the existing taste, aux, and served/seen ranking after D safety. */
	@bindThis
	public async rankPersonalFeedCandidates(
		input: HanamiPersonalFeedGenerationContext,
		preparation: HanamiPersonalFeedCandidatePreparation,
		safeCandidates: readonly HanamiPersonalFeedCandidate[],
	): Promise<readonly HanamiPersonalFeedCandidate[]> {
		this.throwIfGenerationAborted(input.signal);
		if (safeCandidates.length === 0) return Object.freeze([]);
		const recency = await this.getGenerationCandidateServedSeen(input, safeCandidates.map(candidate => candidate.noteId));
		const axisCandidates = new Map<HanamiAxis, ForYouCandidate[]>();
		const original = new Map<string, HanamiPersonalFeedCandidate>();
		for (const candidate of safeCandidates) {
			if ((preparation.tuning.amounts.get(candidate.axis) ?? 0) <= 0) continue;
			const list = axisCandidates.get(candidate.axis) ?? [];
			list.push({
				noteId: candidate.noteId,
				userId: candidate.authorId,
				score: candidate.score,
				...(candidate.term !== undefined ? { term: candidate.term } : {}),
				...(candidate.socialCount !== undefined ? { socialCount: candidate.socialCount } : {}),
				...(candidate.clusterId !== undefined ? { clusterId: candidate.clusterId } : {}),
				...(candidate.bucket !== undefined ? { bucket: candidate.bucket } : {}),
			} as ForYouCandidateWithReason);
			axisCandidates.set(candidate.axis, list);
			original.set(`${candidate.axis}\t${candidate.noteId}`, candidate);
		}

		await this.applyTasteAndBoost(input.userId, axisCandidates, input);
		this.applyRecencyPenalty(axisCandidates, recency.served, recency.seen, true);
		await this.applyTuningWeights(input.userId, axisCandidates, preparation.tuning, input);

		const ranked: HanamiPersonalFeedCandidate[] = [];
		for (const axis of hanamiAxisOrder(preparation.confidence)) {
			for (const candidate of axisCandidates.get(axis) ?? []) {
				const source = original.get(`${axis}\t${candidate.noteId}`);
				if (source == null || candidate.userId == null) continue;
				ranked.push({
					...source,
					authorId: candidate.userId,
					score: candidate.score,
					...(candidate.clusterId !== undefined ? { clusterId: candidate.clusterId } : {}),
					...((candidate as ForYouCandidateWithReason).bucket !== undefined ? { bucket: (candidate as ForYouCandidateWithReason).bucket } : {}),
				});
			}
		}
		this.throwIfGenerationAborted(input.signal);
		return Object.freeze(ranked);
	}

	private async getGenerationLatestReadyRunId(input: HanamiPersonalFeedGenerationContext): Promise<string | null> {
		const rows = await this.generationDbQuery<Array<{ id: string }>>(input, `
			SELECT "id"
			FROM "hanami_foryou_model_run"
			WHERE "kind" = $1 AND "status" = 'ready'
			ORDER BY "startedAt" DESC, "id" DESC
			LIMIT 1
		`, [ALS_RUN_KIND]);
		return rows[0]?.id ?? null;
	}

	private async readGenerationCandidateRecencyRedis(
		input: HanamiPersonalFeedGenerationContext,
		key: string,
		noteIds: readonly string[],
		cutoff: number,
	): Promise<readonly string[]> {
		try {
			const scores = await this.generationBoundary(input, async () => await this.redisClient.zmscore(key, ...noteIds));
			const asOf = Date.parse(input.generatedAt);
			return noteIds.filter((_noteId, index) => {
				const value = scores[index];
				if (value == null) return false;
				const score = Number(value);
				return Number.isFinite(score) && score >= cutoff && score <= asOf;
			});
		} catch {
			this.throwIfGenerationAborted(input.signal);
			return [];
		}
	}

	private async getGenerationCandidateServedSeen(
		input: HanamiPersonalFeedGenerationContext,
		candidateNoteIds: readonly string[],
	): Promise<{ served: Set<string>; seen: Set<string> }> {
		if (this.hanamiGenerationRecommendationService == null) throw new Error('Hanami generation recommendation service is unavailable');
		const noteIds = [...new Set(candidateNoteIds)];
		if (noteIds.length > HANAMI_GENERATION_CANDIDATE_LIMIT) {
			throw new RangeError(`Candidate Note count exceeds ${HANAMI_GENERATION_CANDIDATE_LIMIT}`);
		}
		if (noteIds.length === 0) return { served: new Set(), seen: new Set() };
		const generatedAt = Date.parse(input.generatedAt);
		const durable: HanamiDurableServedSeen = await this.generationBoundary(input, async () => (
			await this.hanamiGenerationRecommendationService!.getDurableServedSeenForCandidates({
				userId: input.userId,
				generatedAt: input.generatedAt,
				noteIds,
				signal: input.signal,
				queryRunner: input.queryRunner,
			})
		));
		const servedIds = await this.readGenerationCandidateRecencyRedis(input, `${HANAMI_SERVED_KEY_PREFIX}${input.userId}`, noteIds, generatedAt - SERVED_TTL_MS);
		const seenIds = await this.readGenerationCandidateRecencyRedis(input, `${HANAMI_SEEN_KEY_PREFIX}${input.userId}`, noteIds, generatedAt - SEEN_TTL_MS);
		return {
			served: new Set([...durable.served, ...servedIds]),
			seen: new Set([...durable.seen, ...seenIds]),
		};
	}

	private async applyTuningWeights(userId: string, candidates: Map<HanamiAxis, ForYouCandidate[]>, tuning: ResolvedHanamiTuning, generation?: HanamiPersonalFeedGenerationContext): Promise<void> {
		if ([...tuning.freshWeights, ...tuning.closeWeights].every(weight => weight === 1)) return;
		const ids = [...new Set([...candidates.values()].flat().map(candidate => candidate.noteId))];
		if (ids.length === 0) return;
		const sql = `SELECT n.id,
			CASE WHEN EXISTS (SELECT 1 FROM following f WHERE f."followerId" = $1 AND f."followeeId" = n."userId") THEN 'directFollow'
				WHEN EXISTS (SELECT 1 FROM following f WHERE f."followerId" = n."userId" AND f."followeeId" = $1) THEN 'known'
				ELSE 'unknown' END AS relationship
			FROM note n WHERE n.id = ANY($2::varchar[])`;
		type Row = { id: string; relationship: ForYouCandidate['relationshipClass'] };
		const rows: Row[] = generation ? await this.generationDbQuery<Row[]>(generation, sql, [userId, ids]) : await this.db.query(sql, [userId, ids]);
		const relationships = new Map(rows.map(row => [row.id, row.relationship]));
		const now = generation ? this.generationNow(generation) : Date.now();
		for (const [axis, list] of candidates) {
			for (const candidate of list) {
				candidate.relationshipClass = relationships.get(candidate.noteId);
				candidate.score = hanamiTuningScore(axis, candidate, this.idService.parse(candidate.noteId).date.getTime(), now, tuning);
			}
			list.sort((a, b) => b.score - a.score);
		}
	}

	private async gatherGenerationCandidates(
		input: HanamiPersonalFeedGenerationContext,
		confidence: HanamiConfidence,
		alsRunId: string | null,
		amounts: ReadonlyMap<HanamiAxis, number>,
		commonCandidates: readonly HanamiPersonalFeedCandidate[],
	): Promise<Map<HanamiAxis, ForYouCandidate[]>> {
		// Candidate-specific recency is applied once after safety filtering.
		const noRecency = new Set<string>();
		const commonByAxis = new Map<HanamiAxis, ForYouCandidate[]>();
		for (const candidate of commonCandidates) {
			if (candidate.origin !== 'commonCandidate') continue;
			const list = commonByAxis.get(candidate.axis) ?? [];
			list.push({
				noteId: candidate.noteId,
				userId: candidate.authorId,
				score: candidate.score,
				...(candidate.term !== undefined ? { term: candidate.term } : {}),
				...(candidate.socialCount !== undefined ? { socialCount: candidate.socialCount } : {}),
			});
			commonByAxis.set(candidate.axis, list);
		}

		if ((amounts.get('trending') ?? 0) > 0) {
			const trendingIds = new Set((commonByAxis.get('trending') ?? []).map(candidate => candidate.noteId));
			const popular = commonByAxis.get('globalPopular') ?? [];
			const remaining = popular.filter(candidate => !trendingIds.has(candidate.noteId));
			commonByAxis.set('globalPopular', remaining);
			this.logger.info(`hanami trend: moved ${popular.length - remaining.length} popular overlaps to trending`);
		}

		const map = new Map<HanamiAxis, ForYouCandidate[]>();
		const order = hanamiAxisOrder(confidence).filter(axis => (amounts.get(axis) ?? 0) > 0);
		for (const axis of order) {
			try {
				let candidates: ForYouCandidate[];
				switch (axis) {
					case 'globalPopular': {
						const affinity = await this.applyAuthorAffinityRerank(input.userId, alsRunId, [...(commonByAxis.get(axis) ?? [])], input);
						candidates = await this.applyTasteClusterOrdering(input.userId, affinity, noRecency, noRecency, input);
						break;
					}
					case 'trending': {
						const trending = commonByAxis.get(axis) ?? [];
						if (trending.length === 0) { candidates = []; break; }
						const following = await this.generationDbQuery<Array<{ id: string }>>(input, `
							SELECT "followeeId" AS id FROM following
							WHERE "followerId" = $1 AND "followeeId" <> $1
							ORDER BY following.id DESC LIMIT $2
						`, [input.userId, SOCIAL_CIRCLE_MAX]);
						const relations = await this.generationDbQuery<Array<{ id: string }>>(input, `
							SELECT "otherUserId" AS id FROM hanami_foryou_relation
							WHERE "userId" = $1 AND "relScore" > 0 AND "otherUserId" <> $1
							ORDER BY "relScore" DESC, "otherUserId" ASC LIMIT $2
						`, [input.userId, SOCIAL_CIRCLE_MAX]);
						const circle = [...new Set([...following, ...relations].map(row => row.id))]
							.filter(id => id !== input.userId).slice(0, SOCIAL_CIRCLE_MAX);
						const terms = [...new Set(trending.flatMap(candidate => candidate.term === undefined ? [] : [candidate.term]))];
						const counts = await this.generationBoundary(input, () => this.hanamiTrendService.countRecentTermAuthors(terms, circle, this.generationNow(input) - SOCIAL_WINDOW_MS));
						const social: ForYouCandidate[] = [];
						const other: ForYouCandidate[] = [];
						for (const candidate of trending) {
							const socialCount = counts.get(candidate.term ?? '') ?? 0;
							if (socialCount >= SOCIAL_MIN) social.push({ ...candidate, socialCount });
							else other.push({ ...candidate });
						}
						const ordered: ForYouCandidate[][] = [];
						for (const tier of [social, other]) {
							const affinity = await this.applyAuthorAffinityRerank(input.userId, alsRunId, tier, input);
							ordered.push(await this.applyTasteClusterOrdering(input.userId, affinity, noRecency, noRecency, input));
						}
						candidates = ordered.flat();
						candidates = candidates.map((candidate, index) => ({ ...candidate, score: (candidates.length - index) / candidates.length }));
						break;
					}
					case 'exploration':
						candidates = [...(commonByAxis.get(axis) ?? [])];
						break;
					case 'fof':
						candidates = await this.fofCandidates(input.userId, false, input);
						break;
					case 'neighborTrending':
						candidates = await this.neighborTrendingCandidates(input.userId, alsRunId, input);
						break;
					case 'reactionSimilar':
						candidates = await this.reactionSimilarCandidates(input.userId, [], noRecency, noRecency, input);
						break;
					case 'catchup':
						candidates = await this.catchupCandidates(input.userId, [], input);
						break;
				}
				map.set(axis, candidates);
			} catch {
				this.throwIfGenerationAborted(input.signal);
				map.set(axis, []);
			}
		}
		this.throwIfGenerationAborted(input.signal);
		return map;
	}

	// ───────────────────────── confidence（§10） ─────────────────────────

	@bindThis
	private async computeConfidence(meId: MiUser['id'], hasFollowing: boolean, alsRunId: string | null, generation?: HanamiPersonalFeedGenerationContext): Promise<HanamiConfidence> {
		const rows = await this.generationDbQuery<Array<{ c: number }>>(generation, `
			SELECT (
				SELECT count(*) FROM (
					SELECT r.id FROM note_reaction r
					WHERE r."userId" = $1
					ORDER BY r.id DESC
					LIMIT ${CONFIDENCE_HIGH_ENGAGEMENT}
				) reaction_threshold
			) + (
				SELECT count(*) FROM (
					SELECT n.id FROM note n
					WHERE n."userId" = $1 AND (n."replyId" IS NOT NULL OR n."renoteId" IS NOT NULL)
					ORDER BY n.id DESC
					LIMIT ${CONFIDENCE_HIGH_ENGAGEMENT}
				) post_threshold
			)::int AS c
		`, [meId]);
		const engagement = Number(rows[0]?.c ?? 0);

		if (engagement >= CONFIDENCE_HIGH_ENGAGEMENT) {
			const hasFactor = alsRunId != null && await this.exists(
				`SELECT 1 FROM "hanami_foryou_user_factor" WHERE "runId" = $1 AND "userId" = $2 LIMIT 1`,
				[alsRunId, meId],
				generation,
			);
			const hasCentroid = await this.exists(
				`SELECT 1 FROM "hanami_foryou_user_centroid" WHERE "userId" = $1 LIMIT 1`,
				[meId],
				generation,
			);
			if (hasFactor && hasCentroid) return 'high';
		}
		if (engagement >= CONFIDENCE_LOW_ENGAGEMENT || hasFollowing) return 'low';
		const hasRelation = await this.exists(
			`SELECT 1 FROM "hanami_foryou_relation" WHERE "userId" = $1 LIMIT 1`,
			[meId],
			generation,
		);
		if (hasRelation) return 'low';
		return 'none';
	}

	private async exists(sql: string, params: unknown[], generation?: HanamiPersonalFeedGenerationContext): Promise<boolean> {
		const rows = await this.generationDbQuery(generation, sql, params);
		return rows.length > 0;
	}

	// ───────────────────────── ユーザー別軸量（7軸） ─────────────────────────

	// ───────────────────────── 候補生成（§4/§5） ─────────────────────────

	@bindThis
	private async gatherCandidates(meId: MiUser['id'], confidence: HanamiConfidence, alsRunId: string | null, followeeIds: string[], withFiles: boolean, amounts: ReadonlyMap<HanamiAxis, number>, served: ReadonlySet<string>, seen: ReadonlySet<string>): Promise<Map<HanamiAxis, ForYouCandidate[]>> {
		const order = hanamiAxisOrder(confidence).filter(axis => (amounts.get(axis) ?? 0) > 0); // exploration を含む
		const map = new Map<HanamiAxis, ForYouCandidate[]>();
		await Promise.all(order.map(async axis => {
			try {
				map.set(axis, await this.candidatesForAxis(axis, meId, alsRunId, followeeIds, withFiles, served, seen));
			} catch {
				map.set(axis, []); // 1軸が落ちても他軸で配信する
			}
		}));
		return map;
	}

	private async candidatesForAxis(axis: HanamiAxis, meId: MiUser['id'], alsRunId: string | null, followeeIds: string[], withFiles: boolean, served: ReadonlySet<string>, seen: ReadonlySet<string>): Promise<ForYouCandidate[]> {
		switch (axis) {
			case 'globalPopular': return this.globalPopularCandidates(meId, alsRunId, served, seen);
			case 'exploration': return this.explorationCandidates();
			case 'trending': return this.trendingCandidates();
			case 'fof': return this.fofCandidates(meId, withFiles);
			case 'neighborTrending': return this.neighborTrendingCandidates(meId, alsRunId);
			case 'reactionSimilar': return this.reactionSimilarCandidates(meId, followeeIds, served, seen);
			case 'catchup': return this.catchupCandidates(meId, followeeIds);
			default: return [];
		}
	}

	/** globalPopular: グローバル人気（公共圏の発見・§4）。engagement 順 × 作者親和度リランク × taste クラスタ枠。 */
	private async globalPopularCandidates(meId: MiUser['id'], alsRunId: string | null, served: ReadonlySet<string>, seen: ReadonlySet<string>): Promise<ForYouCandidate[]> {
		// 発信元にだけある反応も重みをかけて足した、はなみTL 用の人気
		const ranked = await this.featuredService.getHanamiNotesRankingWithScores(GLOBAL_POPULAR_POOL);
		const candidates = ranked.length === 0
			? await this.dbGlobalPopularFallbackCandidates(GLOBAL_POPULAR_POOL)
			: ranked.map(([noteId, score]) => ({ noteId, score }));
		const reranked = await this.applyAuthorAffinityRerank(meId, alsRunId, candidates);
		return this.applyTasteClusterOrdering(meId, reranked, served, seen);
	}

	/**
	 * taste-clustered popular（spec v0.9 §2）: 候補を好みクラスタに割り当て、
	 * クラスタ別%枠（share ∝ size×userWeight、general は固定10%）の重み付き抽選で並べ替える。
	 * クラスタ未生成・mean_vec 無し・埋め込み欠損は general 縮退（現行挙動と同一）で壊れない。
	 */
	private async applyTasteClusterOrdering(meId: MiUser['id'], candidates: ForYouCandidate[], served: ReadonlySet<string>, seen: ReadonlySet<string>, generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		if (candidates.length === 0) return candidates;

		// 縮退パス（クラスタ未生成・mean_vec 無し）: applyRecencyPenalty が globalPopular をスキップするため、
		// 既出のソフト減点はここで従来どおり適用する（さもないとクラスタの無いユーザーで同じ人気が再登場し続ける）。
		const recencyPenaltyFallback = () => {
			if (generation == null) {
				for (const c of candidates) {
					if (served.has(c.noteId)) c.score *= SERVED_SCORE_PENALTY;
					else if (seen.has(c.noteId)) c.score *= SEEN_SCORE_PENALTY;
				}
			}
			return candidates.sort((a, b) => b.score - a.score || (a.noteId < b.noteId ? 1 : a.noteId > b.noteId ? -1 : 0));
		};

		const clusters = await this.generationDbQuery<Array<{ clusterId: number; centroid: number[]; size: number; userWeight: number }>>(generation,
			`SELECT "clusterId", centroid, size, "userWeight"
			 FROM "hanami_foryou_user_taste_cluster" WHERE "userId" = $1 AND model = $2`,
			[meId, TASTE_EMBED_MODEL],
		);
		if (clusters.length === 0) return recencyPenaltyFallback();

		const stateRows = await this.generationDbQuery<Array<{ meanVec: number[] }>>(generation,
			`SELECT "meanVec" FROM "hanami_foryou_taste_state" WHERE model = $1`,
			[TASTE_EMBED_MODEL],
		);
		const meanVec = stateRows[0]?.meanVec;
		if (meanVec == null || meanVec.length === 0) return recencyPenaltyFallback();

		const embRows = await this.generationDbQuery<Array<{ noteId: string; embedding: number[] }>>(generation,
			`SELECT "noteId", embedding FROM "hanami_note_embedding" WHERE model = $1 AND "noteId" = ANY($2)`,
			[TASTE_EMBED_MODEL, candidates.map(c => c.noteId)],
		);
		const embByNote = new Map(embRows.map(r => [r.noteId, r.embedding]));

		// メディア嗜好の較正材料（aux 未生成・反応実績ゼロなら null = 補正なし）。
		const mediaCal = await this.computeMediaOddsCalibration(meId, candidates.map(c => c.noteId), generation);

		// バケツ分け: 最大類似クラスタ（τ未満・埋め込み無しは general、weight=0 クラスタは除外=「表示しない」）。
		// 各バケツは fresh（未見）と shown（served/seen 済み）の二段。未見から先に抽選し、尽きたら既出が
		// 同じクラスタ抽選で後ろに続く＝ページは空にならず、後段の再ソートも不要（A3）。
		type Bucket = { fresh: ClusterLotteryItem[]; shown: ClusterLotteryItem[] };
		const buckets = new Map<ClusterLotteryBucket, Bucket>();
		buckets.set('general', { fresh: [], shown: [] });
		for (const cl of clusters) buckets.set(cl.clusterId, { fresh: [], shown: [] });
		const push = (key: number | 'general', item: ClusterLotteryItem) => {
			const b = buckets.get(key)!;
			(served.has(item.cand.noteId) || seen.has(item.cand.noteId) ? b.shown : b.fresh).push(item);
		};
		for (const cand of candidates) {
			const emb = embByNote.get(cand.noteId);
			if (emb == null) {
				push('general', { cand, bestCos: null, cosNorm: TASTE_COS_NORM_MISSING });
				continue;
			}
			// 平均中心化＋正規化して各クラスタ centroid と cos。
			let norm = 0;
			const centered = new Array<number>(meanVec.length);
			for (let i = 0; i < meanVec.length; i++) {
				const v = (emb[i] ?? 0) - meanVec[i];
				centered[i] = v;
				norm += v * v;
			}
			norm = Math.sqrt(norm) || 1;
			let bestCos = -1;
			let best: typeof clusters[number] | null = null;
			for (const cl of clusters) {
				let dot = 0;
				const len = Math.min(centered.length, cl.centroid.length);
				for (let i = 0; i < len; i++) dot += centered[i] * cl.centroid[i];
				const cos = dot / norm;
				if (cos > bestCos) { bestCos = cos; best = cl; }
			}
			const cosNorm = this.tasteCosNorm(bestCos);
			if (best == null || bestCos < TASTE_TAU_ASSIGN) {
				push('general', { cand, bestCos, cosNorm });
			} else if (Number(best.userWeight) <= 0) {
				// 「表示しない」クラスタに強く一致する候補は general にも流さない（ユーザー意思の尊重）。
			} else {
				push(best.clusterId, { cand, clusterId: best.clusterId, bestCos, cosNorm });
			}
		}

		// share ∝ size×weight、general は総 size×固定比率。
		const totalSize = clusters.reduce((a, c) => a + c.size, 0) || 1;
		const shareOf = new Map<ClusterLotteryBucket, number>();
		for (const cl of clusters) shareOf.set(cl.clusterId, cl.size * Number(cl.userWeight));
		shareOf.set('general', totalSize * TASTE_GENERAL_SHARE);

		return this.drawClusterLottery(buckets, shareOf, mediaCal, candidates.length, it => it.cosNorm ?? TASTE_COS_NORM_MISSING);
	}

	private tasteCosNorm(cos: number | null | undefined): number {
		if (cos == null || !Number.isFinite(cos)) return TASTE_COS_NORM_MISSING;
		return Math.min(TASTE_COS_NORM_CEIL, Math.max(TASTE_COS_NORM_FLOOR, (cos - TASTE_COS_NORM_BASE) / TASTE_COS_NORM_RANGE));
	}

	/**
	 * クラスタ別%枠の重み付き抽選（globalPopular と reactionSimilar で共用）。
	 * 重み付き抽選でクラスタ→softmax でクラスタ内の1件。tier='fresh' が尽きるまで未見だけで回し、
	 * その後 tier='shown' を同じ抽選で続ける。
	 * メディア較正/taste 重みは両段に掛ける: ①バケツ選択 share ×= バケツ残り候補の調整後平均重み
	 * ②バケツ内 softmax 重み ×= odds × taste。reactionSimilar は zset score に cos 焼き込み済みなので taste=1。
	 */
	private drawClusterLottery(
		buckets: Map<ClusterLotteryBucket, { fresh: ClusterLotteryItem[]; shown: ClusterLotteryItem[] }>,
		shareOf: Map<ClusterLotteryBucket, number>,
		mediaCal: { odds: number; mediaNoteIds: Set<string> } | null,
		total: number,
		tasteWeightOf: (it: ClusterLotteryItem) => number = () => 1,
	): ForYouCandidate[] {
		const itemMediaW = (it: { cand: ForYouCandidate }) =>
			mediaCal != null && mediaCal.mediaNoteIds.has(it.cand.noteId) ? mediaCal.odds : 1;
		const itemCombinedW = (it: ClusterLotteryItem) => itemMediaW(it) * tasteWeightOf(it);
		const effShare = (key: ClusterLotteryBucket, items: ClusterLotteryItem[]): number => {
			const share = shareOf.get(key) ?? 0;
			if (!Number.isFinite(share) || share <= 0 || items.length === 0) return 0;
			let w = 0;
			for (const it of items) w += itemCombinedW(it);
			return share * (w / items.length);
		};
		const out: ForYouCandidateWithReason[] = [];
		const drawFrom = (tier: 'fresh' | 'shown') => {
			for (;;) {
				const alive = [...buckets.entries()]
					.map(([key, b]) => ({ bucket: b[tier], weight: effShare(key, b[tier]) }))
					.filter(e => e.bucket.length > 0 && Number.isFinite(e.weight) && e.weight > 0);
				if (alive.length === 0) return;
				let sum = 0;
				for (const b of alive) sum += b.weight;
				let bucket = alive[alive.length - 1].bucket;
				let r = Math.random() * sum;
				for (const b of alive) {
					r -= b.weight;
					if (r <= 0) { bucket = b.bucket; break; }
				}
				// クラスタ内: スコア正規化の softmax で確率的に1件（上位固定を避けて顔ぶれを回す）。
				const maxScore = bucket.reduce((a, b) => Math.max(a, b.cand.score), 0) || 1;
				const weights = bucket.map(b => Math.exp((b.cand.score / maxScore) / TASTE_SOFTMAX_TEMP) * itemCombinedW(b));
				const wsum = weights.reduce((a, b) => a + b, 0);
				let pick = bucket.length - 1;
				let r2 = Math.random() * wsum;
				for (let i = 0; i < bucket.length; i++) {
					r2 -= weights[i];
					if (r2 <= 0) { pick = i; break; }
				}
				const chosen = bucket.splice(pick, 1)[0];
				const result: ForYouCandidateWithReason = { ...chosen.cand, score: (total - out.length) / total };
				if (chosen.clusterId != null) {
					result.clusterId = chosen.clusterId;
					result.bucket = chosen.bucket ?? 'cluster';
				} else if (chosen.bucket != null) {
					result.bucket = chosen.bucket;
				}
				out.push(result);
			}
		};
		drawFrom('fresh');
		drawFrom('shown');
		return out;
	}

	/**
	 * メディア嗜好のオッズ比較正の材料を作る。odds = (r/(1-r)) / (p/(1-p))。
	 * テキストしか埋め込めない以上、絵はベクトル照合の土俵に乗らない（テキスト無し→general 直行・
	 * キャプション→文体クラスタに誤マッチ）ため、taste とは独立にユーザーの顕示選好（反応実績）で
	 * メディア比率を較正する。aux 未生成 or 窓内の反応実績ゼロなら null（補正なし）。
	 */
	private async computeMediaOddsCalibration(meId: MiUser['id'], noteIds: string[], generation?: HanamiPersonalFeedGenerationContext): Promise<{ odds: number; mediaNoteIds: Set<string> } | null> {
		if (noteIds.length === 0) return null;
		const auxRows = await this.generationDbQuery<Array<{ media: number; text: number }>>(generation,
			`SELECT "mediaReactionRate" AS media, "textReactionRate" AS text FROM "hanami_foryou_user_aux" WHERE "userId" = $1`,
			[meId],
		);
		const aux = auxRows[0];
		// media/text とも 0 = 窓内に反応実績なし（嗜好不明）。補正しない。
		if (aux == null || (Number(aux.media) <= 0 && Number(aux.text) <= 0)) return null;

		const rows = await this.generationDbQuery<Array<{ id: string }>>(generation,
			`SELECT id FROM note WHERE id = ANY($1) AND "fileIds" <> '{}'`,
			[noteIds],
		);
		const mediaNoteIds = new Set(rows.map(r => r.id));

		const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
		const r = clamp(Number(aux.media), TASTE_MEDIA_RATE_MIN, TASTE_MEDIA_RATE_MAX);
		const p = clamp(mediaNoteIds.size / noteIds.length, TASTE_MEDIA_RATE_MIN, TASTE_MEDIA_RATE_MAX);
		const odds = clamp((r / (1 - r)) / (p / (1 - p)), TASTE_MEDIA_ODDS_MIN, TASTE_MEDIA_ODDS_MAX);
		return { odds, mediaNoteIds };
	}

	/**
	 * popular軸のサーブ時パーソナライズ: ALS内積（被覆ほぼ100%）＋関係値（被覆〜20%）の
	 * 大きい方を作者親和度として score ×= (1 + β·aff)。素材が無ければ素通し。
	 */
	private async applyAuthorAffinityRerank(meId: MiUser['id'], alsRunId: string | null, candidates: ForYouCandidate[], generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		if (candidates.length === 0) return candidates;

		const authorByNote = new Map<string, string>();
		const missing = candidates.filter(c => c.userId == null).map(c => c.noteId);
		if (missing.length > 0) {
			const rows = await this.generationDbQuery<Array<{ id: string; userId: string }>>(generation,
				'SELECT id, "userId" FROM note WHERE id = ANY($1)',
				[missing],
			);
			for (const r of rows) authorByNote.set(r.id, r.userId);
		}
		const authorOf = (c: ForYouCandidate) => c.userId ?? authorByNote.get(c.noteId);
		const authorIds = [...new Set(candidates.map(authorOf).filter((x): x is string => x != null))];
		if (authorIds.length === 0) return candidates;

		const alsByAuthor = new Map<string, number>();
		if (alsRunId != null) {
			const uf = await this.generationDbQuery<Array<{ factor: number[] }>>(generation,
				'SELECT factor FROM "hanami_foryou_user_factor" WHERE "runId" = $1 AND "userId" = $2 LIMIT 1',
				[alsRunId, meId],
			);
			const userFactor = uf[0]?.factor;
			if (userFactor != null && userFactor.length > 0) {
				const rows = await this.generationDbQuery<Array<{ authorId: string; factor: number[] }>>(generation,
					'SELECT "authorId", factor FROM "hanami_foryou_author_factor" WHERE "runId" = $1 AND "authorId" = ANY($2)',
					[alsRunId, authorIds],
				);
				for (const row of rows) {
					let dot = 0;
					const len = Math.min(userFactor.length, row.factor.length);
					for (let i = 0; i < len; i++) dot += userFactor[i] * row.factor[i];
					if (dot > 0) alsByAuthor.set(row.authorId, dot);
				}
			}
		}

		const relByAuthor = new Map<string, number>();
		{
			const rows = await this.generationDbQuery<Array<{ id: string; relScore: number }>>(generation,
				'SELECT "otherUserId" AS id, "relScore" FROM "hanami_foryou_relation" WHERE "userId" = $1 AND "otherUserId" = ANY($2) AND "relScore" > 0',
				[meId, authorIds],
			);
			for (const r of rows) relByAuthor.set(r.id, Number(r.relScore));
		}

		if (alsByAuthor.size === 0 && relByAuthor.size === 0) return candidates;
		const alsMax = Math.max(...alsByAuthor.values(), 0);
		const relMax = Math.max(...relByAuthor.values(), 0);

		return candidates.map(c => {
			const author = authorOf(c);
			if (author == null) return c;
			const als = alsMax > 0 ? (alsByAuthor.get(author) ?? 0) / alsMax : 0;
			const rel = relMax > 0 ? (relByAuthor.get(author) ?? 0) / relMax : 0;
			const aff = Math.max(als, rel);
			return aff > 0 ? { ...c, score: c.score * (1 + POPULAR_AFFINITY_BETA * aff) } : c;
		});
	}

	/** exploration: globalPopular 母集団からの新鮮候補（§4/§14-D1）。recency 順にして top と差別化、bubble化防止。 */
	private async explorationCandidates(): Promise<ForYouCandidate[]> {
		const ranked = await this.featuredService.getHanamiNotesRankingWithScores(EXPLORATION_POOL);
		if (ranked.length === 0) return this.dbRecentExplorationFallbackCandidates(EXPLORATION_POOL);
		// 新鮮さ重視: noteId（=時刻）降順。interleave の作者dedup と既出統合で多様性を確保する。
		return ranked.map(([noteId]) => noteId).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)).map((noteId, i) => ({ noteId, score: 1 - i / EXPLORATION_POOL }));
	}

	private async dbGlobalPopularFallbackCandidates(limit: number): Promise<ForYouCandidate[]> {
		const sinceId = this.idService.gen(Date.now() - DB_GLOBAL_FALLBACK_WINDOW_MS);
		const rows = await this.db.query(
			`WITH recent AS (
			   SELECT n.id, n."userId"
			   FROM note n
			   WHERE n.id >= $1
			     AND n.visibility IN ('public','home') AND n."channelId" IS NULL
			     AND (n."renoteId" IS NULL OR n.text IS NOT NULL OR n."hasPoll" = TRUE OR n."fileIds" <> '{}')
			   ORDER BY n.id DESC
			   LIMIT $2
			 )
			 SELECT recent.id AS "noteId", recent."userId" AS "userId", count(r.id)::int AS "reactionCount"
			 FROM recent
			 LEFT JOIN note_reaction r ON r."noteId" = recent.id
			 GROUP BY recent.id, recent."userId"
			 ORDER BY count(r.id) DESC, recent.id DESC
			 LIMIT $3`,
			[sinceId, DB_GLOBAL_FALLBACK_SAMPLE, limit],
		) as { noteId: string; userId: string; reactionCount: number }[];
		const max = Math.max(1, ...rows.map(r => Number(r.reactionCount)));
		return rows.map(r => ({ noteId: r.noteId, userId: r.userId, score: (Number(r.reactionCount) || 0) / max }));
	}

	private async dbRecentExplorationFallbackCandidates(limit: number): Promise<ForYouCandidate[]> {
		const sinceId = this.idService.gen(Date.now() - DB_GLOBAL_FALLBACK_WINDOW_MS);
		const rows = await this.db.query(
			`SELECT n.id AS "noteId", n."userId" AS "userId"
			 FROM note n
			 WHERE n.id >= $1
			   AND n.visibility IN ('public','home') AND n."channelId" IS NULL
			   AND (n."renoteId" IS NULL OR n.text IS NOT NULL OR n."hasPoll" = TRUE OR n."fileIds" <> '{}')
			 ORDER BY n.id DESC
			 LIMIT $2`,
			[sinceId, limit],
		) as { noteId: string; userId: string }[];
		const n = rows.length || 1;
		return rows.map((r, i) => ({ noteId: r.noteId, userId: r.userId, score: (n - i) / n }));
	}

	/** trending: global trend 候補（§4）。taste 再ランクは MiniLM 後段（task #9）で接続。 */
	private async trendingCandidates(): Promise<ForYouCandidate[]> {
		const trending = await this.hanamiTrendService.getTrendingNoteIds(TRENDING_POOL);
		const n = trending.length || 1;
		return trending.map(({ noteId, term }, i) => ({ noteId, score: (n - i) / n, term }));
	}

	/** fof: friends-of-follows（§4）。既存実装が bot/suspended/deleted を除外済。ALS taste 再ランクは後段。 */
	private async fofCandidates(meId: MiUser['id'], withFiles: boolean, generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		const fof = generation == null
			? await this.hanamiUserRecommendationService.getFoFNoteIds(meId, FOF_POOL, { withFiles })
			: await this.generationBoundary(generation, async () => await this.hanamiUserRecommendationService.getPersonalFeedFoFNoteIds(generation, FOF_POOL));
		// 友達の友達の候補は 365 日前まで対象にしている。TL に出すのは古さの上限までにする。
		const oldestAllowed = this.generationNow(generation) - HANAMI_TL_NOTE_MAX_AGE_MS;
		const recent = fof.filter(note => {
			const postedAt = this.noteTime(note.noteId);
			return postedAt == null || postedAt >= oldestAllowed;
		});
		const max = recent[0]?.score || 1;
		return recent.map(({ noteId, userId, score }) => ({ noteId, userId, score: score / max }));
	}

	/**
	 * neighborTrending（近くで話題）: 近い人が 48 時間以内に反応した投稿（§4）。
	 * 近い人 = ALS の近傍＋フォロー中＋関係値の上位（buildHanamiNeighborCircle）。ALS の run が無くても、
	 * フォロー中か関係値があれば候補を出す。作者がフォロー中かどうかでは絞らない。
	 * 点数 = 反応した近い人の重みの合計（1 人は 1 回だけ数える）。socialCount = 反応した近い人の人数。
	 */
	private async neighborTrendingCandidates(meId: MiUser['id'], alsRunId: string | null, generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		const relations = await this.generationDbQuery<Array<{ id: string; relScore: number }>>(generation,
			`SELECT "otherUserId" AS id, "relScore" FROM "hanami_foryou_relation" WHERE "userId" = $1 ORDER BY "relScore" DESC, "otherUserId" ASC LIMIT $2`,
			[meId, TOP_RELATION_OTHERS],
		);
		const neighbors = alsRunId == null ? [] : await this.generationDbQuery<Array<{ id: string }>>(generation,
			`SELECT "neighborUserId" AS id FROM "hanami_foryou_neighbor_user" WHERE "runId" = $1 AND "userId" = $2 ORDER BY "rank" ASC, "neighborUserId" ASC LIMIT $3`,
			[alsRunId, meId, NEIGHBOR_ALS_MAX],
		);
		// 上限ぶんだけ取れば足りる（詰める順は関係値 → ALS → フォロー中なので、フォロー中が上限を超えることはない）。
		const followees = await this.generationDbQuery<Array<{ id: string }>>(generation,
			`SELECT "followeeId" AS id FROM following WHERE "followerId" = $1 ORDER BY following.id DESC LIMIT $2`,
			[meId, NEIGHBOR_CIRCLE_MAX],
		);
		const circle = buildHanamiNeighborCircle({
			meId,
			relations,
			alsNeighborIds: neighbors.map(row => row.id),
			followeeIds: followees.map(row => row.id),
		});
		if (circle.size === 0) return [];

		const sinceId = this.idService.gen(this.generationNow(generation) - NEIGHBOR_TRENDING_WINDOW_MS);
		// 反応が最近でも、投稿そのものが古すぎるものは候補にしない。
		const oldestNoteId = this.idService.gen(this.generationNow(generation) - HANAMI_TL_NOTE_MAX_AGE_MS);
		// 近い人の配列 → その人たちの 48 時間以内のリアクション（note_reaction("userId", id) の索引）→ 投稿 の順に引く。
		// LATERAL ＋ 1 人あたりの上限で、1 人ずつ索引を引く形に固定する（サーバー全体の 48 時間ぶんを読まない）。
		// 投稿ごとに先に集計してから note を主キーで引く。
		const rows = await this.generationDbQuery<Array<{ noteId: string; userId: string; score: number; socialCount: number }>>(generation,
			`WITH near AS MATERIALIZED (
				SELECT u.id, u.weight FROM unnest($1::varchar[], $2::float8[]) AS u(id, weight)
			),
			scored AS MATERIALIZED (
				SELECT x."noteId", sum(x.weight)::float8 AS score, count(*)::int AS "socialCount"
				FROM (
					SELECT DISTINCT r."noteId", near.id AS "reactorId", near.weight
					FROM near
					CROSS JOIN LATERAL (
						SELECT nr."noteId" FROM note_reaction nr
						WHERE nr."userId" = near.id AND nr.id >= $3
						ORDER BY nr.id DESC
						LIMIT $6
					) r
				) x
				GROUP BY x."noteId"
			)
			SELECT n.id AS "noteId", n."userId" AS "userId", s.score, s."socialCount"
			FROM scored s
			JOIN note n ON n.id = s."noteId"
			WHERE n.visibility IN ('public','home') AND n."channelId" IS NULL AND n."userId" <> $4 AND n.id >= $7
			ORDER BY s.score DESC, n.id DESC
			LIMIT $5`,
			[[...circle.keys()], [...circle.values()], sinceId, meId, NEIGHBOR_NOTE_POOL, NEIGHBOR_REACTIONS_PER_PERSON, oldestNoteId],
		);
		const max = Number(rows[0]?.score) || 1;
		return rows.map(r => ({ noteId: r.noteId, userId: r.userId, score: Number(r.score) / max, socialCount: Number(r.socialCount) }));
	}

	private async readTasteMatchMeta(meId: MiUser['id'], generation?: HanamiPersonalFeedGenerationContext): Promise<TasteMatchMeta> {
		const fallback = { totalHeat: 0, heatOf: new Map<number, number>(), hasRecentVec: false };
		const hgetall = (this.redisClient as unknown as { hgetall?: (key: string) => Promise<Record<string, string>> }).hgetall;
		if (typeof hgetall !== 'function') return fallback;
		try {
			const raw = await this.generationBoundary(generation, async () => await hgetall.call(this.redisClient, HANAMI_TASTE_MATCH_META_KEY_PREFIX + meId));
			const totalHeatRaw = Number(raw.totalHeat);
			const totalHeat = Number.isFinite(totalHeatRaw) && totalHeatRaw > 0 ? totalHeatRaw : 0;
			const heatOf = new Map<number, number>();
			for (const [field, value] of Object.entries(raw)) {
				if (!field.startsWith('heat:')) continue;
				const clusterId = Number(field.slice('heat:'.length));
				const heat = Number(value);
				if (Number.isInteger(clusterId) && clusterId >= 0 && Number.isFinite(heat) && heat > 0) heatOf.set(clusterId, heat);
			}
			return { totalHeat, heatOf, hasRecentVec: raw.hasRecentVec === '1' };
		} catch {
			if (generation != null) this.throwIfGenerationAborted(generation.signal);
			return fallback;
		}
	}

	/**
	 * reactionSimilar: 興味マッチ新着。バッチ（10分スイープ直後）が全新着×taste クラスタ centroid の
	 * 照合結果をユーザー別 zset に事前計算済み。ここは取り出し＋除外＋クラスタ別%枠の抽選のみ。
	 * 人気条件なし＝リアクションゼロの投稿でも内容が興味に合えば出る（旧 ALS 発見作者方式は廃止）。
	 * フォロー中の作者はホームTL/catchup の領分なので除外（この軸は「未知との出会い」担当）。
	 */
	private async reactionSimilarCandidates(meId: MiUser['id'], followeeIds: string[], served: ReadonlySet<string>, seen: ReadonlySet<string>, generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		const redisRaw = await this.generationBoundary(generation, async () => await this.redisClient.zrevrange(HANAMI_TASTE_MATCH_KEY_PREFIX + meId, 0, TASTE_MATCH_POOL - 1, 'WITHSCORES'));
		const raw = redisRaw.slice(0, TASTE_MATCH_POOL * 2);
		if (raw.length === 0) return [];
		const followees = generation == null
			? new Set(followeeIds)
			: new Set((await this.generationDbQuery<Array<{ id: string }>>(generation, `
				SELECT f."followeeId" AS id
				FROM following f
				WHERE f."followerId" = $1
					AND f."followeeId" = ANY($2::varchar[])
				ORDER BY f."followeeId" ASC
				LIMIT $3
			`, [
				meId,
				[...new Set(raw.flatMap((value, index) => index % 2 === 0 ? [value.split(':')[1]] : []).filter((value): value is string => value != null))],
				TASTE_MATCH_POOL,
			])).map(row => row.id));

		// share 計算と userWeight 失効チェック用（クラスタ再構築後〜次スイープ≦10分の間、旧 clusterId が
		// zset に残り得る → 現行クラスタに無い id は捨てる）。
		const clusters = await this.generationDbQuery<Array<{ clusterId: number; size: number; userWeight: number }>>(generation,
			`SELECT "clusterId", size, "userWeight" FROM "hanami_foryou_user_taste_cluster" WHERE "userId" = $1 AND model = $2`,
			[meId, TASTE_EMBED_MODEL],
		);
		if (clusters.length === 0) return [];
		const clusterOf = new Map(clusters.map(c => [c.clusterId, c]));
		const meta = await this.readTasteMatchMeta(meId, generation);

		// 窓外ガード（v0.7 R2-H1）: バッチが止まった/対象から外れたユーザーの zset は最大 TTL48h 残る。
		// 24h 窓より古いノートはここで捨てる（バッチ健在なら no-op）。
		const windowFloor = this.generationNow(generation) - TASTE_MATCH_WINDOW_MS;

		const buckets = new Map<ClusterLotteryBucket, { fresh: ClusterLotteryItem[]; shown: ClusterLotteryItem[] }>();
		let total = 0;
		for (let i = 0; i + 1 < raw.length; i += 2) {
			const [noteId, authorId, cidStr] = raw[i].split(':');
			if (authorId === meId || followees.has(authorId)) continue;
			if (this.idService.parse(noteId).date.getTime() < windowFloor) continue;
			const score = Number(raw[i + 1]);
			if (!Number.isFinite(score)) continue;

			let bucketKey: number | 'r';
			let clusterId: number | undefined;
			let bucket: ReasonBucket;
			if (cidStr === 'r') {
				bucketKey = 'r';
				bucket = 'recent';
			} else {
				const parsedClusterId = Number(cidStr);
				const cl = clusterOf.get(parsedClusterId);
				if (cl == null || Number(cl.userWeight) <= 0) continue;
				bucketKey = parsedClusterId;
				clusterId = parsedClusterId;
				bucket = 'cluster';
			}
			// zset score = cos×鮮度（バッチ側焼き込み）。ここでは再計算しない。
			const item: ClusterLotteryItem = { cand: { noteId, userId: authorId, score, bucket }, clusterId, bucket };
			let b = buckets.get(bucketKey);
			if (b == null) { b = { fresh: [], shown: [] }; buckets.set(bucketKey, b); }
			(served.has(noteId) || seen.has(noteId) ? b.shown : b.fresh).push(item);
			total++;
		}
		if (total === 0) return [];

		// cluster share ∝ size×userWeight×recent heat boost。純粋な興味軸なので general バケツは持たない
		//（anti-bubble は globalPopular の general と exploration が担う）。
		const shareOf = new Map<ClusterLotteryBucket, number>();
		let clusterShareSum = 0;
		for (const cl of clusters) {
			if (!buckets.has(cl.clusterId)) continue;
			const baseShare = cl.size * Number(cl.userWeight);
			if (!Number.isFinite(baseShare) || baseShare <= 0) continue;
			const heatNorm = meta.totalHeat > 0 ? ((meta.heatOf.get(cl.clusterId) ?? 0) / meta.totalHeat) : 0;
			const share = baseShare * (1 + TASTE_HEAT_BETA * heatNorm);
			shareOf.set(cl.clusterId, share);
			clusterShareSum += share;
		}
		if (buckets.has('r')) {
			const hasClusterBucket = [...buckets.keys()].some(key => typeof key === 'number');
			const recentRatio = meta.hasRecentVec && meta.totalHeat > 0
				? TASTE_RECENT_SHARE_MAX * Math.min(1, meta.totalHeat / TASTE_HEAT_SAT)
				: 0;
			let recentShare = 0;
			if (recentRatio > 0) {
				if (clusterShareSum > 0) {
					recentShare = recentRatio * clusterShareSum / (1 - recentRatio);
				} else if (!hasClusterBucket) {
					recentShare = 1;
				}
			}
			shareOf.set('r', recentShare);
		}
		const mediaCal = await this.computeMediaOddsCalibration(meId, [...buckets.values()].flatMap(b => [...b.fresh, ...b.shown].map(it => it.cand.noteId)), generation);
		return this.drawClusterLottery(buckets, shareOf, mediaCal, total, () => 1);
	}

	/** catchup: フォロー＋高 affinity(関係値) の未読回収（§4）。7d 窓。未読判定は interleave の served/seen 除外に委譲。 */
	private async catchupCandidates(meId: MiUser['id'], followeeIds: string[], generation?: HanamiPersonalFeedGenerationContext): Promise<ForYouCandidate[]> {
		if (generation != null) {
			const sinceId = this.idService.gen(this.generationNow(generation) - CATCHUP_WINDOW_MS);
			// 作者ごとに反応の多い数件までに絞ってから、点数（関係の近さ × 反応）の高い順に切る。
			// 点数の式は下の JS と同じ（SQL では、切る前の全候補の最大の反応数で割る）。
			const rows = await this.generationDbQuery<Array<{ noteId: string; userId: string; reactionCount: number; relScore: number; maxRel: number; maxReaction?: number }>>(generation, `
				WITH top_relation AS MATERIALIZED (
					SELECT "otherUserId" AS id, "relScore"
					FROM "hanami_foryou_relation"
					WHERE "userId" = $1
					ORDER BY "relScore" DESC, "otherUserId" ASC
					LIMIT $2
				),
				authors AS MATERIALIZED (
					SELECT id FROM top_relation
					UNION
					SELECT f."followeeId" FROM following f WHERE f."followerId" = $1
				),
				counted AS (
					SELECT n.id AS "noteId", n."userId" AS "userId", count(r.id)::int AS "reactionCount",
						COALESCE(tr."relScore", 0)::float8 AS "relScore"
					FROM authors a
					JOIN note n ON n."userId" = a.id AND n.id >= $3
					JOIN note_reaction r ON r."noteId" = n.id AND r.id >= $3
					LEFT JOIN top_relation tr ON tr.id = n."userId"
					WHERE n.id >= $3
						AND n.visibility IN ('public','home') AND n."channelId" IS NULL AND n."userId" <> $1
						AND (n."replyId" IS NULL OR n."replyUserId" = n."userId")
						AND (n."renoteId" IS NULL OR n.text IS NOT NULL OR n."hasPoll" = TRUE OR n."fileIds" <> '{}')
					GROUP BY n.id, n."userId", tr."relScore"
				),
				ranked AS (
					SELECT c.*,
						row_number() OVER (PARTITION BY c."userId" ORDER BY c."reactionCount" DESC, c."noteId" DESC) AS "authorRank",
						GREATEST(1, max(c."reactionCount") OVER ())::int AS "maxReaction",
						GREATEST(1, COALESCE((SELECT max("relScore") FROM top_relation), 1))::float8 AS "maxRel"
					FROM counted c
				)
				SELECT k."noteId", k."userId", k."reactionCount", k."relScore", k."maxRel", k."maxReaction"
				FROM ranked k
				WHERE k."authorRank" <= $5
				ORDER BY ((k."relScore" / k."maxRel") + ${CATCHUP_RELATION_FLOOR}) * (${CATCHUP_REACTION_FLOOR} + k."reactionCount"::float8 / k."maxReaction") DESC, k."noteId" DESC
				LIMIT $4
			`, [meId, TOP_RELATION_OTHERS, sinceId, CATCHUP_NOTE_POOL, CATCHUP_NOTES_PER_AUTHOR]);
			const maxReaction = Math.max(1, ...rows.map(row => Number(row.maxReaction) || Number(row.reactionCount) || 0));
			return rows
				.map(row => ({
					noteId: row.noteId,
					userId: row.userId,
					w: ((Number(row.relScore) / Math.max(1, Number(row.maxRel))) + CATCHUP_RELATION_FLOOR) * (CATCHUP_REACTION_FLOOR + (Number(row.reactionCount) / maxReaction)),
				}))
				.sort((a, b) => b.w - a.w || (a.noteId < b.noteId ? 1 : -1))
				.map(row => ({ noteId: row.noteId, userId: row.userId, score: row.w }));
		}
		const rel = await this.generationDbQuery<Array<{ id: string; relScore: number }>>(generation,
			`SELECT "otherUserId" AS id, "relScore" FROM "hanami_foryou_relation" WHERE "userId" = $1 ORDER BY "relScore" DESC, "otherUserId" ASC LIMIT $2`,
			[meId, TOP_RELATION_OTHERS],
		);
		const relScore = new Map(rel.map(r => [r.id, Number(r.relScore)]));
		const sourceIds = [...new Set([...followeeIds, ...rel.map(r => r.id)])];
		if (sourceIds.length === 0) return [];
		const maxRel = Math.max(1, ...relScore.values());
		const sinceId = this.idService.gen(this.generationNow(generation) - CATCHUP_WINDOW_MS);
		const rows = await this.generationDbQuery<Array<{ noteId: string; userId: string; reactionCount: number }>>(generation,
			`SELECT n.id AS "noteId", n."userId" AS "userId", count(r.id)::int AS "reactionCount"
			 FROM note n
			 JOIN note_reaction r ON r."noteId" = n.id AND r.id >= $2
			 WHERE n."userId" = ANY($1) AND n.id >= $2
			   AND n.visibility IN ('public','home') AND n."channelId" IS NULL AND n."userId" <> $3
			   AND (n."replyId" IS NULL OR n."replyUserId" = n."userId")
			   AND (n."renoteId" IS NULL OR n.text IS NOT NULL OR n."hasPoll" = TRUE OR n."fileIds" <> '{}')
			 GROUP BY n.id, n."userId"
			 ORDER BY count(r.id) DESC, n.id DESC
			 LIMIT $4`,
			[sourceIds, sinceId, meId, CATCHUP_NOTE_POOL],
		);
		const maxReaction = Math.max(1, ...rows.map(r => Number(r.reactionCount)));
		// 近い人ほど優先（relScore）しつつ、7日以内に実際に反応が伸びた量も見る。
		return rows
			.map(r => {
				const relation = (relScore.get(r.userId) ?? 0) / maxRel + 0.3;
				const growth = Number(r.reactionCount) / maxReaction;
				return { noteId: r.noteId, userId: r.userId, w: relation * (0.5 + growth) };
			})
			.sort((a, b) => b.w - a.w || (a.noteId < b.noteId ? 1 : -1))
			.map(r => ({ noteId: r.noteId, userId: r.userId, score: r.w }));
	}

	/** userId が無い候補（globalPopular/trending/exploration）の作者を一括解決（interleave の作者dedup 用）。 */
	private async resolveAuthors(map: Map<HanamiAxis, ForYouCandidate[]>): Promise<void> {
		const missing = new Set<string>();
		for (const list of map.values()) for (const c of list) if (c.userId == null) missing.add(c.noteId);
		if (missing.size === 0) return;
		const rows = await this.notesRepository.createQueryBuilder('note')
			.select('note.id', 'id')
			.addSelect('note.userId', 'userId')
			.where('note.id IN (:...ids)', { ids: [...missing] })
			.getRawMany<{ id: string; userId: string }>();
		const authorOf = new Map(rows.map(r => [r.id, r.userId]));
		for (const list of map.values()) for (const c of list) if (c.userId == null) c.userId = authorOf.get(c.noteId) ?? null;
	}

	/**
	 * 前段除外（interleave の前）: noteベースのグローバル安全＋ユーザーのメディア設定で候補を絞る。
	 * 除外で空いた枠は interleave が残り候補で埋め直す＝hideSensitive/hideMedia でも痩せない。
	 * 失敗時は絞らない（後段 filterAndPack が安全を担保する）。
	 */
	private async pruneGloballyUnsafe(me: MiLocalUser, map: Map<HanamiAxis, ForYouCandidate[]>, withFiles: boolean): Promise<void> {
		const ids = new Set<string>();
		for (const list of map.values()) for (const c of list) ids.add(c.noteId);
		if (ids.size === 0) return;
		try {
			const safe = await this.hanamiForYouSafetyService.filterGloballySafeIds([...ids], me, withFiles);
			for (const [axis, list] of map) map.set(axis, list.filter(c => safe.has(c.noteId)));
		} catch {
			// 絞らない（後段 safety が担保）。
		}
	}

	/** 既出（served/seen）を軸内スコアの弱い減点として反映し再ソートする（除外・tier ゲートは廃止＝決定論）。 */
	private applyRecencyPenalty(map: Map<HanamiAxis, ForYouCandidate[]>, served: Set<string>, seen: Set<string>, includeTasteAxes = false): void {
		for (const [axis, list] of map.entries()) {
			// globalPopular / reactionSimilar は taste cluster 枠が既出を「未見優先の二段抽選」で内包処理済み。
			// ここで再ソートするとクラスタ別%枠の並びが壊れる（A3）。
			if (!includeTasteAxes && (axis === 'globalPopular' || axis === 'reactionSimilar')) continue;
			for (const c of list) {
				if (served.has(c.noteId)) c.score *= SERVED_SCORE_PENALTY;
				else if (seen.has(c.noteId)) c.score *= SEEN_SCORE_PENALTY;
			}
			list.sort((a, b) => b.score - a.score || (a.noteId < b.noteId ? 1 : a.noteId > b.noteId ? -1 : 0));
		}
	}

	// ───────────────────────── MiniLM taste 再ランク＋aux boost（§5/§6/§14-D7） ─────────────────────────

	/**
	 * 軸内候補を MiniLM taste（user_centroid との cosine）で再ランクし、aux（活動リズム・メディア嗜好）で弱く補正する。
	 * 主役は quota/軸内score。ここは微補正（タイブレーク程度）＝§14-D7。exploration は多様性枠なので掛けない。
	 * centroid/aux が未生成なら no-op（cold-start。バッチが回れば自然に効き始める）。
	 */
	private async applyTasteAndBoost(meId: MiUser['id'], axisCandidates: Map<HanamiAxis, ForYouCandidate[]>, generation?: HanamiPersonalFeedGenerationContext): Promise<void> {
		const auxRows = await this.generationDbQuery<Array<{ hist: Record<string, number>; media: number }>>(generation,
			`SELECT "activeHourHist" AS hist, "mediaReactionRate" AS media FROM "hanami_foryou_user_aux" WHERE "userId" = $1`,
			[meId],
		);
		const aux = auxRows[0] ?? null;
		const centRows = await this.generationDbQuery<Array<{ centroid: number[] }>>(generation,
			`SELECT "centroid" FROM "hanami_foryou_user_centroid" WHERE "userId" = $1 AND "model" = $2`,
			[meId, FORYOU_EMBEDDING_MODEL],
		);
		const centroid = centRows[0]?.centroid ?? null;
		if (aux == null && centroid == null) return; // cold-start: 何も持っていない

		const ids = new Set<string>();
		for (const list of axisCandidates.values()) for (const c of list) ids.add(c.noteId);
		if (ids.size === 0) return;
		const idList = [...ids];

		const embMap = new Map<string, number[]>();
		if (centroid != null) {
			const embRows = await this.generationDbQuery<Array<{ id: string; emb: number[] }>>(generation,
				`SELECT "noteId" AS id, "embedding" AS emb FROM "hanami_note_embedding" WHERE "model" = $1 AND "noteId" = ANY($2)`,
				[FORYOU_EMBEDDING_MODEL, idList],
			);
			for (const r of embRows) embMap.set(r.id, r.emb);
		}

		const noteMeta = new Map<string, { hr: number; hasMedia: boolean; hasText: boolean }>();
		let peakHours = new Set<number>();
		let textHeavy = false;
		if (aux != null) {
			const metaRows = await this.generationDbQuery<Array<{ id: string; hasMedia: boolean; hasText: boolean }>>(generation,
				`SELECT n.id AS id,
				        (n."fileIds" <> '{}') AS "hasMedia", (n.text IS NOT NULL) AS "hasText"
				 FROM note n WHERE n.id = ANY($1)`,
				[idList],
			);
			for (const r of metaRows) {
				const hr = (this.idService.parse(r.id).date.getUTCHours() + 9) % 24;
				noteMeta.set(r.id, { hr, hasMedia: r.hasMedia, hasText: r.hasText });
			}
			const hist = aux.hist ?? {};
			peakHours = new Set(Object.entries(hist).map(([h, c]) => [Number(h), Number(c)] as [number, number]).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, AUX_PEAK_HOURS).map(e => e[0]));
			textHeavy = Number(aux.media) < AUX_TEXT_HEAVY_THRESHOLD;
		}

		for (const [axis, list] of axisCandidates) {
			if (axis === 'exploration') continue; // 多様性枠は補正しない
			// globalPopular / reactionSimilar は taste cluster 枠が並びを所有する。aux 補正でも sort が入り
			// クラスタ別%枠と未見優先の二段順が壊れるため、全補正をスキップ（A3）。
			// reactionSimilar は候補自体が taste 照合済みなので二重の taste 補正にもなる。
			if (axis === 'globalPopular' || axis === 'reactionSimilar') continue;
			for (const c of list) {
				let mult = 1;
				const tasteWeight = TASTE_RERANK_WEIGHT_BY_AXIS[axis] ?? 0;
				if (centroid != null && tasteWeight > 0) {
					const emb = embMap.get(c.noteId);
					if (emb != null) mult *= 1 + (tasteWeight * Math.max(0, this.dot(centroid, emb)));
				}
				if (aux != null) {
					const m = noteMeta.get(c.noteId);
					if (m != null) {
						if (peakHours.has(m.hr)) mult *= 1 + AUX_HOUR_BOOST;
						if (textHeavy && m.hasMedia && !m.hasText) mult *= 1 - AUX_MEDIA_DISCOUNT;
					}
				}
				c.score *= mult;
			}
			list.sort((a, b) => b.score - a.score || (a.noteId < b.noteId ? 1 : a.noteId > b.noteId ? -1 : 0));
		}
	}

	// cosine（centroid/embedding はバッチで正規化済 → 内積で可）。
	private dot(a: number[], b: number[]): number {
		const n = Math.min(a.length, b.length);
		let s = 0;
		for (let i = 0; i < n; i++) s += a[i] * b[i];
		return s;
	}

	// ───────────────────────── meta / served 記録 ─────────────────────────

	private markMeta(notes: Packed<'Note'>[], reasonOf: Map<string, ReasonMeta>, showReason: boolean): void {
		for (const note of notes) {
			const meta = note as Record<string, unknown>;
			meta._hanamiRecommended = true;
			const reason = reasonOf.get(note.id);
			// クライアントに出すのは最小限（sources 等は provenance/測定用）。UI 用に軸を表示語彙へ寄せる。
			// clusterId はインライン「この興味を減らす」（spec §3.2/Phase D）の材料としてクラスタ由来軸のみ添える。
			if (showReason && reason) meta._hanamiReason = { reason: AXIS_TO_UI_REASON[reason.source], term: reason.term, clusterId: reason.clusterId, bucket: reason.bucket };
		}
	}

	private provenanceSource(reason: ReasonMeta): string {
		if (reason.source === 'reactionSimilar' && reason.bucket === 'recent') return 'reactionSimilar:r';
		if ((reason.source === 'globalPopular' || reason.source === 'reactionSimilar') && reason.clusterId != null) return `${reason.source}:c${reason.clusterId}`;
		return reason.source;
	}

	/** served を Redis（短期重複排除）＋ PG provenance（source=枠を消費した軸）＋ fof shown に記録。 */
	@bindThis
	private async recordServed(meId: MiUser['id'], notes: Packed<'Note'>[], reasonOf: Map<string, ReasonMeta>): Promise<void> {
		if (notes.length === 0) return;
		const noteIds = notes.map(n => n.id);
		try {
			await this.hanamiRecommendationService.recordServed(meId, noteIds); // Redis served zset（既存と共有）
			const fofAuthorIds = notes.filter(n => reasonOf.get(n.id)?.source === 'fof').map(n => n.userId);
			if (fofAuthorIds.length > 0) await this.hanamiUserRecommendationService.recordShown(meId, fofAuthorIds);
			await this.hanamiForYouProvenanceService.recordServedEvents(
				meId,
				notes.map(n => {
					const reason = reasonOf.get(n.id);
					if (reason == null) return { noteId: n.id, source: null };
					// taste cluster 経由は source に :c{k} を添える（§6 クラスタ別転換率の計測口）。
					// clusterId は note 単位で merge されるため、クラスタ枠を持つ軸が枠を消費した時だけ付ける
					//（trending 等が枠を消費した pick に :c を付けると軸別統計が汚れる）。
					return { noteId: n.id, source: this.provenanceSource(reason) };
				}),
			);
		} catch (err) {
			// eslint-disable-next-line no-console
			console.error('hanami foryou: recordServed failed', err);
		}
	}
}
