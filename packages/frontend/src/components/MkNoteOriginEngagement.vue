<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<div class="_gaps_s">
	<MkLoading v-if="view == null && !loadFailed"/>
	<MkInfo v-else-if="view == null" warn>{{ i18n.ts._hana._originEngagement._states.error }}</MkInfo>
	<template v-else>
		<div :class="$style.head">
			<div v-if="view.reactionCount != null || view.renoteCount != null" :class="$style.counts">
				<span v-if="view.reactionCount != null"><i class="ti ti-icons"></i> {{ i18n.ts.reactions }} <b>{{ number(view.reactionCount) }}</b></span>
				<span v-if="view.renoteCount != null"><i class="ti ti-repeat"></i> {{ i18n.ts.renotes }} <b>{{ number(view.renoteCount) }}</b></span>
			</div>
			<div v-if="view.route != null" :class="$style.sub">
				<span>{{ i18n.ts._hana._originEngagement.route }}: {{ originRouteLabel(view.route) }}</span>
				<I18n v-if="view.fetchedAt != null" :src="i18n.ts._hana._originEngagement.fetchedAt" tag="span">
					<template #time><MkTime :time="view.fetchedAt"/></template>
				</I18n>
			</div>
			<div v-if="view.state !== 'ignored' && view.state !== 'disabled'" :class="$style.note">{{ i18n.ts._hana._originEngagement.caution }}</div>
		</div>

		<MkInfo v-if="stateMessage != null" warn>{{ stateMessage }}</MkInfo>

		<MkTab v-model="kind" :tabs="kindTabs"/>

		<div v-if="listMessage != null || canFetchAgain" :class="$style.listStatus">
			<MkLoading v-if="view.list.status === 'syncing'" :inline="true" :em="true"/>
			<span v-if="listMessage != null">{{ listMessage }}</span>
			<button v-if="canFetchAgain" class="_textButton" :disabled="fetching" @click="fetchAgain">{{ i18n.ts._hana._originEngagement.fetchAgain }}</button>
		</div>

		<template v-if="kind === 'reactions'">
			<div v-if="reactionChoices.length > 0" :class="$style.reactionTabs">
				<button class="_button" :class="[$style.reactionTab, { [$style.reactionTabActive]: reactionFilter == null }]" :aria-pressed="reactionFilter == null" @click="reactionFilter = null">{{ i18n.ts.all }}</button>
				<button
					v-for="choice in reactionChoices"
					:key="choice.reaction"
					class="_button"
					:class="[$style.reactionTab, { [$style.reactionTabActive]: reactionFilter === choice.reaction }]"
					:aria-pressed="reactionFilter === choice.reaction"
					@click="reactionFilter = choice.reaction"
				>
					<MkReactionIcon :reaction="choice.reaction" :emojiUrl="view.reactionEmojis[choice.reaction]"/>
					<span :class="$style.reactionTabCount">{{ number(choice.count) }}</span>
				</button>
			</div>
			<MkPagination :paginator="reactionsPaginator" :forceDisableInfiniteScroll="true">
				<template #default="{ items }">
					<div>
						<MkNoteOriginEngagementItem
							v-for="item in items"
							:key="item.id"
							:user="item.user"
							:username="item.username"
							:host="item.host"
							:route="item.route"
							:time="item.reactedAt"
						>
							<!-- このサーバーが知らない絵文字は、ツールチップでは画像を出せないので付けない -->
							<MkReactionIcon :reaction="item.reaction" :emojiUrl="item.emojiUrl ?? undefined" :withTooltip="item.emojiUrl == null"/>
						</MkNoteOriginEngagementItem>
					</div>
				</template>
			</MkPagination>
		</template>
		<MkPagination v-else :paginator="renotesPaginator" :forceDisableInfiniteScroll="true">
			<template #default="{ items }">
				<div>
					<MkNoteOriginEngagementItem
						v-for="item in items"
						:key="item.id"
						:user="item.user"
						:username="item.username"
						:host="item.host"
						:route="item.route"
						:time="item.renotedAt"
					>
						<template v-if="item.isQuote">
							<MkA v-if="item.noteId != null" :to="`/notes/${item.noteId}`" :class="$style.quote">{{ i18n.ts.quote }}</MkA>
							<a v-else-if="item.uri != null && item.uri.startsWith('https://')" :href="item.uri" :title="item.uri" target="_blank" rel="noopener noreferrer" :class="$style.quote">{{ i18n.ts.quote }} <i class="ti ti-external-link"></i></a>
							<span v-else :class="$style.quote">{{ i18n.ts.quote }}</span>
						</template>
					</MkNoteOriginEngagementItem>
				</div>
			</template>
		</MkPagination>

		<div :class="$style.note">{{ i18n.ts._hana._originEngagement.routeHelp }}</div>
	</template>
</div>
</template>

<script lang="ts" setup>
import { computed, markRaw, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkInfo from '@/components/MkInfo.vue';
import MkNoteOriginEngagementItem from '@/components/MkNoteOriginEngagement.item.vue';
import MkPagination from '@/components/MkPagination.vue';
import MkReactionIcon from '@/components/MkReactionIcon.vue';
import MkTab from '@/components/MkTab.vue';
import * as os from '@/os.js';
import number from '@/filters/number.js';
import { i18n } from '@/i18n.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { Paginator } from '@/utility/paginator.js';

type View = Misskey.entities.NotesOriginEngagementShowResponse;

const props = defineProps<{
	noteId: string;
}>();

const emit = defineEmits<{
	(ev: 'update', view: View): void;
}>();

// 一覧を取り終えるまで様子を見る間隔。発信元への取得は最長 4 分ほどで終わる
const POLL_DELAYS = [2000, 3000, 4000, 5000];
const MAX_POLLS = 70;

const view = ref<View | null>(null);
const loadFailed = ref(false);
const fetching = ref(false);
const kind = ref<'reactions' | 'renotes'>('reactions');
const reactionFilter = ref<string | null>(null);

const kindTabs: { key: 'reactions' | 'renotes'; icon: string; label: string }[] = [
	{ key: 'reactions', icon: 'ti ti-icons', label: i18n.ts.reactions },
	{ key: 'renotes', icon: 'ti ti-repeat', label: i18n.ts.renotes },
];

const reactionsPaginator = markRaw(new Paginator('notes/origin-engagement/reactions', {
	limit: 20,
	canFetchDetection: 'limit',
	computedParams: computed(() => ({
		noteId: props.noteId,
		reaction: reactionFilter.value,
	})),
}));

const renotesPaginator = markRaw(new Paginator('notes/origin-engagement/renotes', {
	limit: 20,
	canFetchDetection: 'limit',
	params: {
		noteId: props.noteId,
	},
}));

const reactionChoices = computed(() => {
	if (view.value == null) return [];
	return Object.entries(view.value.reactions)
		.map(([reaction, count]) => ({ reaction, count }))
		.sort((a, b) => b.count - a.count);
});

// 取り直しで選んでいたリアクションが無くなったら、絞り込みを外す
watch(reactionChoices, choices => {
	if (reactionFilter.value != null && !choices.some(choice => choice.reaction === reactionFilter.value)) reactionFilter.value = null;
});

function originRouteLabel(route: NonNullable<View['route']>): string {
	return route === 'misskey-api'
		? i18n.ts._hana._originEngagement._routes.misskeyApi
		: i18n.ts._hana._originEngagement._routes.mastodonApi;
}

const stateMessage = computed(() => {
	switch (view.value?.state) {
		case 'disabled': return i18n.ts._hana._originEngagement._states.disabled;
		case 'ignored': return i18n.ts._hana._originEngagement._states.ignored;
		case 'restricted': return i18n.ts._hana._originEngagement._states.restricted;
		case 'gone': return i18n.ts._hana._originEngagement._states.gone;
		case 'unsupported': return i18n.ts._hana._originEngagement._states.unsupported;
		case 'notAllowed': return i18n.ts._hana._originEngagement._states.notAllowed;
		case 'error': return i18n.ts._hana._originEngagement._states.error;
		default: return null;
	}
});

const listMessage = computed(() => {
	const list = view.value?.list;
	if (list == null) return null;
	if (list.status === 'syncing') return i18n.ts._hana._originEngagement.syncing;
	if (list.status === 'error') return i18n.ts._hana._originEngagement.listError;
	// 頼んだのに取りに行かなかった（混んでいる・頼まれすぎ）
	if (list.status === 'none') return view.value?.state === 'ok' ? i18n.ts._hana._originEngagement.notSynced : null;
	if (list.status !== 'done') return null;

	const messages: string[] = [];
	const complete = kind.value === 'reactions' ? list.reactionComplete : list.renoteComplete;
	if (!complete) messages.push(i18n.ts._hana._originEngagement.incomplete);
	if (list.unresolvedUserCount > 0) messages.push(i18n.tsx._hana._originEngagement.unresolved({ n: number(list.unresolvedUserCount) }));
	return messages.length > 0 ? messages.join(' ') : null;
});

// 失敗したとき・登録できていない人が残っているときは、取り直しを頼める（取り直してよいかはサーバーが決める）
const canFetchAgain = computed(() => {
	const v = view.value;
	if (v == null || v.state !== 'ok') return false;
	return v.list.status === 'error' || v.list.status === 'none' || (v.list.status === 'done' && v.list.unresolvedUserCount > 0);
});

let disposed = false;
// ページは使い回される（KeepAlive）。離れている間は様子見のタイマーを張らない
let active = true;
let pollTimer: number | null = null;
let pollCount = 0;
// 古い問い合わせの答えが後から届いても使わない
let requestSeq = 0;

/** 答えを使ったら true（途中で別の読み込みが始まって捨てたら false） */
async function load(syncLists: boolean): Promise<boolean> {
	stopPolling();
	const seq = ++requestSeq;
	const wasSyncing = view.value?.list.status === 'syncing';

	let res: View;
	try {
		res = await misskeyApi('notes/origin-engagement/show', { noteId: props.noteId, syncLists });
	} catch {
		if (seq !== requestSeq || disposed) return false;
		if (view.value == null) loadFailed.value = true;
		else schedulePoll();
		return true;
	}
	if (seq !== requestSeq || disposed) return false;

	view.value = res;
	emit('update', res);

	// 取り終えたら、見えている一覧を読み直す（見えていない方は、切り替えたときに読み込まれる）
	if (wasSyncing && res.list.status !== 'syncing') {
		if (kind.value === 'reactions') reactionsPaginator.reload();
		else renotesPaginator.reload();
	}

	schedulePoll();
	return true;
}

function schedulePoll(): void {
	stopPolling();
	if (disposed || !active || view.value?.list.status !== 'syncing' || pollCount >= MAX_POLLS) return;

	const delay = POLL_DELAYS[Math.min(pollCount, POLL_DELAYS.length - 1)];
	pollCount++;
	pollTimer = window.setTimeout(() => {
		pollTimer = null;
		load(false);
	}, delay);
}

async function fetchAgain(): Promise<void> {
	if (fetching.value) return;
	fetching.value = true;
	pollCount = 0;
	let applied = false;
	try {
		applied = await load(true);
	} finally {
		fetching.value = false;
	}
	if (disposed || !applied) return;
	if (view.value?.list.status !== 'syncing') os.toast(i18n.ts._hana._originEngagement.tryLater);
}

function stopPolling(): void {
	if (pollTimer != null) window.clearTimeout(pollTimer);
	pollTimer = null;
}

onMounted(() => {
	load(true);
});

// ページは使い回されるので、離れている間は様子見を止め、戻ったら続ける
onDeactivated(() => {
	active = false;
	stopPolling();
});

onActivated(() => {
	// 最初の表示のときに呼ばれることもある（そのときは何もしない）。離れていたページに戻ってきたとき（同じ投稿を開き直したとき）は、開いたときと同じように取り直しを頼む
	const reopened = !active;
	active = true;
	if (reopened) {
		pollCount = 0;
		load(true);
	} else if (view.value?.list.status === 'syncing' && pollTimer == null) {
		load(false);
	}
});

onUnmounted(() => {
	disposed = true;
	stopPolling();
});
</script>

<style lang="scss" module>
.head {
	display: flex;
	flex-direction: column;
	gap: 4px;
}

.counts {
	display: flex;
	flex-wrap: wrap;
	gap: 4px 16px;
}

.sub {
	display: flex;
	flex-wrap: wrap;
	gap: 0 12px;
	font-size: 0.85em;
	opacity: 0.8;
}

.note {
	font-size: 0.8em;
	opacity: 0.7;
}

.listStatus {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 4px 8px;
	font-size: 0.85em;
}

.reactionTabs {
	display: flex;
	gap: 8px;
	flex-wrap: wrap;
}

.reactionTab {
	display: inline-flex;
	align-items: center;
	padding: 4px 6px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 6px;
}

.reactionTabActive {
	border-color: var(--MI_THEME-accent);
}

.reactionTabCount {
	margin-left: 4px;
}

.quote {
	padding: 1px 6px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 4px;
	font-size: 0.75em;
	white-space: nowrap;
}
</style>
