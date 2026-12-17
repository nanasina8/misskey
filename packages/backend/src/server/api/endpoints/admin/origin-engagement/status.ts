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
