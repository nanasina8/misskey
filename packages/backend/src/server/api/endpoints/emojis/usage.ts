/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { Endpoint } from '@/server/api/endpoint-base.js';
import { CUSTOM_EMOJI_USAGE_WINDOW_DAYS, CustomEmojiUsageService } from '@/core/CustomEmojiUsageService.js';

export const meta = {
	tags: ['meta'],

	description: 'Get how often local custom emojis are used as reactions, by all local users (precomputed about once a day) and by the requesting user. Used to order emoji search results.',

	requireCredential: true,
	kind: 'read:account',

	limit: {
		duration: 1000 * 60 * 60,
		max: 60,
	},

	res: {
		type: 'object',
		optional: false, nullable: false,
		properties: {
			aggregatedAt: {
				type: 'string',
				optional: false, nullable: false,
				format: 'date-time',
			},
			windowDays: {
				type: 'integer',
				optional: false, nullable: false,
			},
			server: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					properties: {
						name: { type: 'string', optional: false, nullable: false },
						users: { type: 'integer', optional: false, nullable: false },
						count: { type: 'integer', optional: false, nullable: false },
					},
				},
			},
			mine: {
				type: 'array',
				optional: false, nullable: false,
				items: {
					type: 'object',
					optional: false, nullable: false,
					properties: {
						name: { type: 'string', optional: false, nullable: false },
						count: { type: 'integer', optional: false, nullable: false },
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

@Injectable()
export default class extends Endpoint<typeof meta, typeof paramDef> { // eslint-disable-line import/no-default-export
	constructor(
		private customEmojiUsageService: CustomEmojiUsageService,
	) {
		super(meta, paramDef, async (ps, me) => {
			const [server, mine] = await Promise.all([
				this.customEmojiUsageService.getServerUsage(),
				this.customEmojiUsageService.getUserUsage(me.id),
			]);

			return {
				aggregatedAt: new Date(server.aggregatedAt).toISOString(),
				windowDays: CUSTOM_EMOJI_USAGE_WINDOW_DAYS,
				server: server.emojis,
				mine,
			};
		});
	}
}
