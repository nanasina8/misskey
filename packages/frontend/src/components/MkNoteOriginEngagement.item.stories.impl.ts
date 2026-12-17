/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable import/no-default-export */
import type { StoryObj } from '@storybook/vue3';
import { userLite } from '../../.storybook/fakes.js';
import MkNoteOriginEngagementItem from './MkNoteOriginEngagement.item.vue';

export const Default = {
	render(args) {
		return {
			components: { MkNoteOriginEngagementItem },
			setup() {
				return { args };
			},
			template: '<div style="width: 480px; max-width: 100%;"><MkNoteOriginEngagementItem v-bind="args">👍</MkNoteOriginEngagementItem></div>',
		};
	},
	args: {
		user: userLite(),
		username: 'miskist',
		host: 'misskey-hub.net',
		route: 'federation',
		time: new Date('2023-03-31T23:00:00Z').toISOString(),
	},
	parameters: {
		layout: 'centered',
	},
} satisfies StoryObj<typeof MkNoteOriginEngagementItem>;

export const FromOrigin = {
	...Default,
	args: {
		...Default.args,
		route: 'misskey-api',
	},
} satisfies StoryObj<typeof MkNoteOriginEngagementItem>;

export const NotRegistered = {
	...Default,
	args: {
		...Default.args,
		user: null,
		route: 'mastodon-api',
		time: null,
	},
} satisfies StoryObj<typeof MkNoteOriginEngagementItem>;
