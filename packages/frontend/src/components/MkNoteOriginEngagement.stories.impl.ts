/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable import/no-default-export */
import type { StoryObj } from '@storybook/vue3';
import { HttpResponse, http } from 'msw';
import type * as Misskey from 'misskey-js';
import { userLite } from '../../.storybook/fakes.js';
import { commonHandlers } from '../../.storybook/mocks.js';
import MkNoteOriginEngagement from './MkNoteOriginEngagement.vue';

const base = new Date('2023-04-01T00:00:00Z').getTime();
const minutesAgo = (minutes: number) => new Date(base - minutes * 60 * 1000).toISOString();

function view(patch: Partial<Misskey.entities.NotesOriginEngagementShowResponse> = {}): Misskey.entities.NotesOriginEngagementShowResponse {
	return {
		state: 'ok',
		detail: null,
		route: 'misskey-api',
		fetchedAt: minutesAgo(3),
		reactionCount: 381,
		renoteCount: 162,
		reactions: { '👍': 200, '❤': 120, '🎉': 61 },
		reactionEmojis: {},
		list: {
			status: 'done',
			syncedAt: minutesAgo(3),
			reactionComplete: true,
			renoteComplete: false,
			unresolvedUserCount: 12,
		},
		...patch,
	};
}

const reactions: Misskey.entities.NotesOriginEngagementReactionsResponse = [
	{ id: 'r1', reaction: '👍', emojiUrl: null, route: 'local', reactedAt: minutesAgo(5), fetchedAt: null, username: 'alice', host: null, user: userLite('u1', 'alice', null, 'Alice') },
	{ id: 'r2', reaction: '❤', emojiUrl: null, route: 'federation', reactedAt: minutesAgo(30), fetchedAt: null, username: 'bob', host: 'misskey.example', user: userLite('u2', 'bob', 'misskey.example', 'Bob') },
	{ id: 'r3', reaction: '🎉', emojiUrl: null, route: 'misskey-api', reactedAt: minutesAgo(90), fetchedAt: minutesAgo(3), username: 'carol', host: 'origin.example', user: userLite('u3', 'carol', 'origin.example', 'Carol') },
	{ id: 'r4', reaction: '👍', emojiUrl: null, route: 'misskey-api', reactedAt: minutesAgo(120), fetchedAt: minutesAgo(3), username: 'dan', host: 'third.example', user: null },
];

const renotes: Misskey.entities.NotesOriginEngagementRenotesResponse = [
	{ id: 'n1', route: 'federation', isQuote: false, noteId: 'n1', uri: 'https://misskey.example/notes/n1/activity', renotedAt: minutesAgo(10), fetchedAt: null, username: 'bob', host: 'misskey.example', user: userLite('u2', 'bob', 'misskey.example', 'Bob') },
	{ id: 'n2', route: 'misskey-api', isQuote: true, noteId: null, uri: 'https://origin.example/notes/n2', renotedAt: minutesAgo(60), fetchedAt: minutesAgo(3), username: 'erin', host: 'origin.example', user: null },
];

function story(show: Misskey.entities.NotesOriginEngagementShowResponse) {
	return {
		render(args) {
			return {
				components: { MkNoteOriginEngagement },
				setup() {
					return { args };
				},
				template: '<div style="width: 560px; max-width: 100%;"><MkNoteOriginEngagement v-bind="args"/></div>',
			};
		},
		args: {
			noteId: 'somenoteid',
		},
		parameters: {
			layout: 'centered',
			msw: {
				handlers: [
					...commonHandlers,
					http.post('/api/notes/origin-engagement/show', () => HttpResponse.json(show)),
					http.post('/api/notes/origin-engagement/reactions', () => HttpResponse.json(reactions)),
					http.post('/api/notes/origin-engagement/renotes', () => HttpResponse.json(renotes)),
				],
			},
		},
	} satisfies StoryObj<typeof MkNoteOriginEngagement>;
}

export const Default = story(view());

export const Mastodon = story(view({
	route: 'mastodon-api',
	reactionCount: 120,
	renoteCount: 40,
	reactions: { '❤': 120 },
	list: { status: 'done', syncedAt: minutesAgo(3), reactionComplete: true, renoteComplete: true, unresolvedUserCount: 0 },
}));

export const Restricted = story(view({
	state: 'restricted',
	detail: 'CONTENT_RESTRICTED_BY_SERVER',
	reactionCount: null,
	renoteCount: null,
	reactions: {},
	list: { status: 'none', syncedAt: null, reactionComplete: false, renoteComplete: false, unresolvedUserCount: 0 },
}));
