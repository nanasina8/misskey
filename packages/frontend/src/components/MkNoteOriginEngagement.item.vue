<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div :class="$style.root">
	<MkA :to="userPage(user ?? { username, host })" :class="$style.who">
		<MkAvatar v-if="user != null" :user="user" :class="$style.avatar"/>
		<div v-else :class="[$style.avatar, $style.avatarBlank]"><i class="ti ti-user"></i></div>
		<div :class="$style.names">
			<MkUserName v-if="user != null" :user="user" :nowrap="true" :class="$style.name"/>
			<span v-else :class="$style.name">{{ username }}</span>
			<span :class="$style.acct">@{{ username }}<template v-if="host != null">@{{ host }}</template></span>
		</div>
	</MkA>
	<div v-if="$slots.default" :class="$style.mark"><slot></slot></div>
	<div :class="$style.meta">
		<span :class="[$style.route, { [$style.routeOrigin]: isOrigin }]" :title="routeTitle">
			{{ routeLabel }}<template v-if="user == null"> · {{ i18n.ts._hana._originEngagement.notRegistered }}</template>
		</span>
		<MkTime v-if="time != null" :time="time" :class="$style.time"/>
		<span v-else :class="$style.time">{{ i18n.ts._hana._originEngagement.unknownTime }}</span>
	</div>
</div>
</template>

<script lang="ts" setup>
import { computed } from 'vue';
import * as Misskey from 'misskey-js';
import { userPage } from '@@/js/user.js';
import { i18n } from '@/i18n.js';

const props = defineProps<{
	/** このサーバーに登録できている人だけ入る */
	user: Misskey.entities.UserLite | null;
	username: string;
	/** このサーバーの人は null */
	host: string | null;
	route: Misskey.entities.NotesOriginEngagementReactionsResponse[number]['route'];
	time: string | null;
}>();

const isOrigin = computed(() => props.route === 'misskey-api' || props.route === 'mastodon-api');

const routeLabel = computed(() => {
	switch (props.route) {
		case 'local': return i18n.ts._hana._originEngagement._routes.local;
		case 'federation': return i18n.ts._hana._originEngagement._routes.federation;
		default: return i18n.ts._hana._originEngagement._routes.origin;
	}
});

const routeTitle = computed(() => {
	switch (props.route) {
		case 'misskey-api': return i18n.ts._hana._originEngagement._routes.misskeyApi;
		case 'mastodon-api': return i18n.ts._hana._originEngagement._routes.mastodonApi;
		default: return routeLabel.value;
	}
});
</script>

<style lang="scss" module>
.root {
	display: flex;
	align-items: center;
	gap: 10px;
	padding: 8px 0;
	min-width: 0;

	& + & {
		border-top: solid 0.5px var(--MI_THEME-divider);
	}
}

.who {
	display: flex;
	align-items: center;
	gap: 10px;
	flex: 1;
	min-width: 0;
	color: inherit;
	text-decoration: none;
}

.avatar {
	flex-shrink: 0;
	width: 36px;
	height: 36px;
}

.avatarBlank {
	display: grid;
	place-items: center;
	border-radius: 100%;
	background: var(--MI_THEME-buttonBg);

	> i {
		opacity: 0.6;
	}
}

.names {
	display: flex;
	flex-direction: column;
	min-width: 0;
	line-height: 1.3;
}

.name {
	font-weight: bold;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.acct {
	font-size: 0.85em;
	opacity: 0.7;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

.mark {
	flex-shrink: 0;
	font-size: 1.2em;
}

.meta {
	flex-shrink: 0;
	display: flex;
	flex-direction: column;
	align-items: flex-end;
	gap: 2px;
	font-size: 0.8em;
}

.route {
	padding: 1px 6px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 4px;
	white-space: nowrap;
}

.routeOrigin {
	border-style: dashed;
	opacity: 0.85;
}

.time {
	opacity: 0.7;
	white-space: nowrap;
}
</style>
