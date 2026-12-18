/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { NoteOriginEngagementHealthService, noteOriginHealthIssueCodes, noteOriginHealthSeverities } from '@/core/NoteOriginEngagementHealthService.js';
import { noteOriginActorHostPauseReasons } from '@/core/NoteOriginActorService.js';
import { noteOriginEngagementListStatuses } from '@/models/NoteOriginEngagement.js';

const count = { type: 'number', optional: false, nullable: false } as const;
const nullableCount = { type: 'number', optional: false, nullable: true } as const;
const nullableDate = { type: 'string', optional: false, nullable: true, format: 'date-time' } as const;

export const meta = {
	tags: ['admin'],

	requireCredential: true,
	requireModerator: true,
	kind: 'read:admin:origin-engagement',

	// 集計は 30 秒覚えているので、続けて呼んでも重くはならない。定期的な監視には十分な回数にしてある
	limit: {
		duration: 1000 * 60 * 60,
		max: 600,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			generatedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
			// いちばん重い問題の重さ（問題が無ければ ok）
			severity: { type: 'string', optional: false, nullable: false, enum: noteOriginHealthSeverities },
			// 条件に当てはまった問題（value は判定に使った値、threshold はその境目）
			issues: {
				type: 'array', optional: false, nullable: false,
				items: {
					type: 'object', optional: false, nullable: false,
					properties: {
						code: { type: 'string', optional: false, nullable: false, enum: noteOriginHealthIssueCodes },
						severity: { type: 'string', optional: false, nullable: false, enum: ['info', 'warn', 'error'] },
						value: nullableCount,
						threshold: nullableCount,
					},
				},
			},
			settings: {
				type: 'object', optional: false, nullable: false,
				properties: {
					enabled: { type: 'boolean', optional: false, nullable: false },
					sweepEnabled: { type: 'boolean', optional: false, nullable: false },
					federationEnabled: { type: 'boolean', optional: false, nullable: false },
					listThreshold: count,
					dailyNewUsers: count,
					listRetentionDays: count,
					rankingWeight: count,
					ignoredHostCount: count,
				},
			},
			// 裏の定期取得（30 分ごと）
			sweep: {
				type: 'object', optional: false, nullable: false,
				properties: {
					lastStartedAt: nullableDate,
					lastFinishedAt: nullableDate,
					minutesSinceLastRun: nullableCount,
					lastDurationSec: nullableCount,
					runs24h: count,
					truncatedRuns24h: count,
					listTruncatedRuns24h: count,
					requests24h: count,
					failedRequests24h: count,
					skippedHostCount: count,
				},
			},
			// 発信元の数の取得（投稿から 2〜48 時間で、こちらに反応が届いている他サーバーの投稿のうち、取れた割合）
			stats: {
				type: 'object', optional: false, nullable: false,
				properties: {
					eligible: count,
					fetched: count,
					ok: count,
					coverage: nullableCount,
				},
			},
			// 誰が反応したかの一覧（投稿から 2 時間〜7 日で、発信元の反応がしきい値以上の投稿）
			lists: {
				type: 'object', optional: false, nullable: false,
				properties: {
					threshold: count,
					targets: count,
					done: count,
					waiting: count,
					error: count,
					reactionRows: count,
					reactionRowsLinked: count,
					renoteRows: count,
					renoteRowsLinked: count,
					synced24h: count,
					failed24h: count,
					rows24h: count,
				},
			},
			// 一覧に出てきた人の登録
			people: {
				type: 'object', optional: false, nullable: false,
				properties: {
					pendingActors: count,
					dailyCap: count,
					attempts24h: count,
					registered24h: count,
					failed24h: count,
					linkedRows24h: count,
					failures24h: {
						type: 'object', optional: false, nullable: false,
						properties: {
							gone: count,
							refused: count,
							rateLimited: count,
							temporary: count,
							invalid: count,
							noLookup: count,
						},
					},
					failingHosts: {
						type: 'array', optional: false, nullable: false,
						items: {
							type: 'object', optional: false, nullable: false,
							properties: {
								host: { type: 'string', optional: false, nullable: false },
								reason: { type: 'string', optional: false, nullable: false },
								count,
							},
						},
					},
					pausedHosts: {
						type: 'array', optional: false, nullable: false,
						items: {
							type: 'object', optional: false, nullable: false,
							properties: {
								host: { type: 'string', optional: false, nullable: false },
								reason: { type: 'string', optional: false, nullable: false, enum: noteOriginActorHostPauseReasons },
								until: { type: 'string', optional: false, nullable: false, format: 'date-time' },
							},
						},
					},
				},
			},
			// はなみTL の人気の上位にいる他サーバーの投稿で、表示している数のうち、一覧に出せる人の割合
			popular: {
				type: 'object', optional: false, nullable: false,
				properties: {
					checked: count,
					displayedReactions: count,
					listedUsers: count,
					ratio: nullableCount,
					withoutList: count,
					worst: {
						type: 'array', optional: false, nullable: false,
						items: {
							type: 'object', optional: false, nullable: false,
							properties: {
								noteId: { type: 'string', optional: false, nullable: false, format: 'id' },
								host: { type: 'string', optional: false, nullable: false },
								displayed: count,
								listed: count,
								unlinked: count,
								listStatus: { type: 'string', optional: false, nullable: true, enum: noteOriginEngagementListStatuses },
							},
						},
					},
				},
			},
			// 誰かが投稿を開いた・カーソルを乗せたときの取得を、見送った回数（直近 24 時間）
			onDemand: {
				type: 'object', optional: false, nullable: false,
				properties: {
					// 一覧: 同時に進める数の上限に届いていた
					listDeclinedBusy24h: count,
					// 一覧: 人ごと・発信元ごとの、1 時間あたりの回数の上限に届いていた
					listDeclinedBudget24h: count,
					// 数: 人ごと・発信元ごとの、1 時間あたりの回数の上限に届いていた
					statsDeclinedBudget24h: count,
				},
			},
			// 直近 24 時間の、1 時間ごとの数（古い順）
			hourly: {
				type: 'array', optional: false, nullable: false,
				items: {
					type: 'object', optional: false, nullable: false,
					properties: {
						startedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
						originRequests: count,
						originFailed: count,
						listSynced: count,
						listFailed: count,
						listRows: count,
						linkedRows: count,
						resolveAttempted: count,
						resolveRegistered: count,
					},
				},
			},
		},
	},
} as const;

export const paramDef = {
	type: 'object',
	properties: {},
	required: [],
} as const;

/**
 * 発信元から反応を取る機能の様子を、まとめて返す（監視用）。
 * 問題は条件で自動的に見つけて issues に入れるので、外からはこの API を定期的に呼ぶだけで様子が分かる。
 * 集計は 30 秒に 1 回（続けて呼んでも、同じ結果を返す）。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private noteOriginEngagementHealthService: NoteOriginEngagementHealthService,
	) {
		super(meta, paramDef, async () => {
			return await this.noteOriginEngagementHealthService.get();
		});
	}
}
