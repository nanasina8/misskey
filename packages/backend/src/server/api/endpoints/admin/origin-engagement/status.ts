/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import type { MiMeta } from '@/models/_.js';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { DI } from '@/di-symbols.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';

const sweepHostReasons = ['noBulk', 'restricted', 'rateLimited', 'error'] as const;

export const meta = {
	tags: ['admin'],

	requireCredential: true,
	requireModerator: true,
	kind: 'read:admin:origin-engagement',

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			enabled: { type: 'boolean', optional: false, nullable: false },
			sweepEnabled: { type: 'boolean', optional: false, nullable: false },
			rankingWeight: { type: 'number', optional: false, nullable: false },
			// 裏で「誰が反応したか」の一覧も取る投稿のしきい値（発信元の反応の数。0 なら裏では取らない）
			listThreshold: { type: 'number', optional: false, nullable: false },
			// 一覧に出てきた知らない人を、新しく登録する人数の上限（直近 24 時間。0 なら登録しない）
			dailyNewUsers: { type: 'number', optional: false, nullable: false },
			// 一覧を残す日数（0 なら消さない）
			listRetentionDays: { type: 'number', optional: false, nullable: false },
			// 管理者が「信用しない」にしているサーバー（モデレーターも見られるよう、admin/meta とは別にここで返す）
			ignoredHosts: {
				type: 'array', optional: false, nullable: false,
				items: { type: 'string', optional: false, nullable: false },
			},
			// 最近の裏の定期取得（新しい順、最大 2 日分）
			runs: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					properties: {
						startedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
						finishedAt: { type: 'string', optional: false, nullable: false, format: 'date-time' },
						due: { type: 'number', optional: false, nullable: false },
						checked: { type: 'number', optional: false, nullable: false },
						found: { type: 'number', optional: false, nullable: false },
						missing: { type: 'number', optional: false, nullable: false },
						alreadyFresh: { type: 'number', optional: false, nullable: false },
						bulkRequests: { type: 'number', optional: false, nullable: false },
						singleRequests: { type: 'number', optional: false, nullable: false },
						failedRequests: { type: 'number', optional: false, nullable: false },
						hostsSkipped: { type: 'number', optional: false, nullable: false },
						credited: { type: 'number', optional: false, nullable: false },
						truncated: { type: 'boolean', optional: false, nullable: false },
						// 誰が反応したかの一覧（取る時期が来ていた投稿・取れた投稿・失敗した投稿・頼みごと・増えた行・取りきれなかったか）
						listsDue: { type: 'number', optional: false, nullable: false },
						listsSynced: { type: 'number', optional: false, nullable: false },
						listsFailed: { type: 'number', optional: false, nullable: false },
						listRequests: { type: 'number', optional: false, nullable: false },
						listRows: { type: 'number', optional: false, nullable: false },
						listsTruncated: { type: 'boolean', optional: false, nullable: false },
						// 人の結び付け（結び付けた行・新しく登録を試した人・登録できた人・できなかった人・1 日の上限に届いたか）
						peopleLinked: { type: 'number', optional: false, nullable: false },
						peopleAttempted: { type: 'number', optional: false, nullable: false },
						peopleRegistered: { type: 'number', optional: false, nullable: false },
						peopleFailed: { type: 'number', optional: false, nullable: false },
						peopleCapReached: { type: 'boolean', optional: false, nullable: false },
						// 残す日数を過ぎて、一覧を消した投稿の数
						expiredLists: { type: 'number', optional: false, nullable: false },
					},
				},
			},
			// 裏の定期取得から、しばらく外している相手
			skippedHosts: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					properties: {
						host: { type: 'string', optional: false, nullable: false },
						reason: { type: 'string', optional: false, nullable: false, enum: sweepHostReasons },
						until: { type: 'string', optional: false, nullable: false, format: 'date-time' },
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
 * 発信元から反応を取る機能が、裏でちゃんと動いているか（定期取得の記録と、外している相手）。
 */
@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		@Inject(DI.meta)
		private serverSettings: MiMeta,

		private noteOriginEngagementService: NoteOriginEngagementService,
	) {
		super(meta, paramDef, async () => {
			const [runs, skippedHosts] = await Promise.all([
				this.noteOriginEngagementService.getSweepRuns(),
				this.noteOriginEngagementService.getSweepHostStates(),
			]);

			return {
				enabled: this.serverSettings.enableNoteOriginEngagement,
				sweepEnabled: this.serverSettings.enableNoteOriginEngagementSweep,
				rankingWeight: this.serverSettings.noteOriginEngagementRankingWeight,
				listThreshold: this.serverSettings.noteOriginEngagementListThreshold,
				dailyNewUsers: this.serverSettings.noteOriginEngagementDailyNewUsers,
				listRetentionDays: this.serverSettings.noteOriginEngagementListRetentionDays,
				ignoredHosts: this.serverSettings.noteOriginEngagementIgnoredHosts,
				runs: runs.map(run => ({
					startedAt: run.startedAt.toISOString(),
					finishedAt: run.finishedAt.toISOString(),
					due: run.due,
					checked: run.checked,
					found: run.found,
					missing: run.missing,
					alreadyFresh: run.alreadyFresh,
					bulkRequests: run.requests.bulk,
					singleRequests: run.requests.single,
					failedRequests: run.requests.failed,
					hostsSkipped: run.hostsSkipped,
					credited: run.credited,
					truncated: run.truncated,
					listsDue: run.lists.due,
					listsSynced: run.lists.synced,
					listsFailed: run.lists.failed,
					listRequests: run.lists.requests,
					listRows: run.lists.rows,
					listsTruncated: run.lists.truncated,
					peopleLinked: run.people.linked,
					peopleAttempted: run.people.attempted,
					peopleRegistered: run.people.registered,
					peopleFailed: run.people.failed,
					peopleCapReached: run.people.capReached,
					expiredLists: run.expiredLists,
				})),
				skippedHosts: skippedHosts.map(x => ({
					host: x.host,
					reason: x.reason,
					until: x.until.toISOString(),
				})),
			};
		});
	}
}
