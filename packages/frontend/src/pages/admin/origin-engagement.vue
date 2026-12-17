<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions">
	<div class="_spacer" style="--MI_SPACER-w: 1000px;">
		<div class="_gaps">
			<MkInfo>{{ i18n.ts._hana._originEngagement._admin.description }}</MkInfo>

			<MkFolder :defaultOpen="true">
				<template #icon><i class="ti ti-settings"></i></template>
				<template #label>{{ i18n.ts.settings }}</template>
				<template v-if="settingsForm.modified.value" #footer>
					<MkFormFooter :form="settingsForm"/>
				</template>

				<div class="_gaps">
					<MkInfo v-if="!iAmAdmin">{{ i18n.ts._hana._originEngagement._admin.adminOnly }}</MkInfo>
					<MkSwitch v-model="settingsForm.state.enableNoteOriginEngagement" :disabled="!iAmAdmin">
						<template #label>{{ i18n.ts._hana._originEngagement.enable }}<span v-if="settingsForm.modifiedStates.enableNoteOriginEngagement" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement.enableDescription }}</template>
					</MkSwitch>
					<MkSwitch v-model="settingsForm.state.enableNoteOriginEngagementSweep" :disabled="!iAmAdmin || !settingsForm.state.enableNoteOriginEngagement">
						<template #label>{{ i18n.ts._hana._originEngagement._admin.sweep }}<span v-if="settingsForm.modifiedStates.enableNoteOriginEngagementSweep" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement._admin.sweepDescription }}</template>
					</MkSwitch>
					<MkRadios v-model="settingsForm.state.noteOriginEngagementRankingWeight" :options="weightOptions" vertical>
						<template #label>{{ i18n.ts._hana._originEngagement._admin.rankingWeight }}<span v-if="settingsForm.modifiedStates.noteOriginEngagementRankingWeight" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement._admin.rankingWeightDescription }}</template>
					</MkRadios>
				</div>
			</MkFolder>

			<MkFolder :defaultOpen="true">
				<template #icon><i class="ti ti-clock-play"></i></template>
				<template #label>{{ i18n.ts._hana._originEngagement._admin.sweepStatus }}</template>
				<template v-if="lastRun != null" #suffix><MkTime :time="lastRun.finishedAt"/></template>

				<MkLoading v-if="status == null && !statusFailed"/>
				<MkError v-else-if="status == null" @retry="loadStatus"/>
				<div v-else class="_gaps_s">
					<MkInfo v-if="!status.enabled" warn>{{ i18n.ts._hana._originEngagement._admin.disabled }}</MkInfo>
					<MkInfo v-else-if="!status.sweepEnabled">{{ i18n.ts._hana._originEngagement._admin.sweepOff }}</MkInfo>
					<MkInfo v-if="lastRun?.truncated" warn>{{ i18n.ts._hana._originEngagement._admin.truncated }}</MkInfo>

					<div :class="$style.keyValues">
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.lastRun }}</template>
							<template #value>
								<MkTime v-if="lastRun != null" :time="lastRun.finishedAt" mode="detail"/>
								<span v-else>{{ i18n.ts._hana._originEngagement._admin.neverRun }}</span>
							</template>
						</MkKeyValue>
						<template v-if="lastRun != null">
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runChecked }}</template>
								<template #value>{{ i18n.tsx._hana._originEngagement._admin.runCheckedValue({ checked: number(lastRun.checked), found: number(lastRun.found), missing: number(lastRun.missing) }) }}</template>
							</MkKeyValue>
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runRequests }}</template>
								<template #value>{{ i18n.tsx._hana._originEngagement._admin.runRequestsValue({ bulk: number(lastRun.bulkRequests), single: number(lastRun.singleRequests), failed: number(lastRun.failedRequests) }) }}</template>
							</MkKeyValue>
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runFresh }}</template>
								<template #value>{{ number(lastRun.alreadyFresh) }}</template>
							</MkKeyValue>
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runCredited }}</template>
								<template #value>{{ number(lastRun.credited) }}</template>
							</MkKeyValue>
						</template>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.last24h }}</template>
							<template #value>{{ i18n.tsx._hana._originEngagement._admin.last24hValue({ runs: number(last24h.runs), checked: number(last24h.checked), requests: number(last24h.requests), credited: number(last24h.credited) }) }}</template>
						</MkKeyValue>
					</div>

					<div>
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.skippedHosts }}</div>
						<div v-if="status.skippedHosts.length === 0" :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.noSkippedHosts }}</div>
						<div v-for="skipped in status.skippedHosts" :key="skipped.host" :class="$style.skippedRow">
							<MkA :to="`/instance-info/${skipped.host}`" class="_link">{{ skipped.host }}</MkA>
							<span :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin._skipReasons[skipped.reason] }}</span>
							<I18n :src="i18n.ts._hana._originEngagement._admin.until" tag="span" :class="$style.sub">
								<template #time><MkTime :time="skipped.until"/></template>
							</I18n>
						</div>
					</div>
				</div>
			</MkFolder>

			<MkFolder :defaultOpen="true">
				<template #icon><i class="ti ti-server"></i></template>
				<template #label>{{ i18n.ts._hana._originEngagement._admin.hosts }}</template>

				<div class="_gaps_s">
					<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.hostsDescription }}</div>

					<div :class="$style.ignoredBox">
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.ignoredHosts }}</div>
						<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.ignoredHostsDescription }}</div>
						<div :class="$style.chips">
							<span v-for="host in ignoredHosts" :key="host" :class="$style.chip">
								{{ host }}
								<button v-if="iAmAdmin" class="_button" :class="$style.chipRemove" :aria-label="i18n.ts._hana._originEngagement._admin.unignore" @click="removeIgnoredEntry(host)"><i class="ti ti-x"></i></button>
							</span>
							<span v-if="ignoredHosts.length === 0" :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.noSkippedHosts }}</span>
						</div>
						<div v-if="iAmAdmin" :class="$style.addRow">
							<MkInput v-model="newIgnoredHost" small type="text" placeholder="example.com" style="flex: 1; margin: 0;">
								<template #label>{{ i18n.ts.host }}</template>
							</MkInput>
							<MkButton small rounded :disabled="newIgnoredHost.trim() === ''" @click="addIgnoredHost">{{ i18n.ts._hana._originEngagement._admin.addIgnoredHost }}</MkButton>
						</div>
					</div>

					<MkInput v-model="hostQuery" type="search" :debounce="true">
						<template #prefix><i class="ti ti-search"></i></template>
						<template #label>{{ i18n.ts.host }}</template>
					</MkInput>

					<MkError v-if="hostsFailed && hosts.length === 0" @retry="loadHosts(true)"/>
					<MkLoading v-else-if="hostsLoading && hosts.length === 0"/>
					<div v-else-if="hosts.length === 0" :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.noHosts }}</div>

					<div v-for="row in hosts" :key="row.host" :class="$style.hostRow">
						<div :class="$style.hostHead">
							<MkA :to="`/instance-info/${row.host}`" class="_link" :class="$style.hostName">{{ row.host }}</MkA>
							<span v-if="row.ignored" :class="$style.badge">{{ i18n.ts._hana._originEngagement._admin.ignore }}</span>
						</div>
						<div :class="$style.numbers">
							<span>{{ i18n.tsx._hana._originEngagement._admin.noteCount({ ok: number(row.okCount), total: number(row.noteCount) }) }}</span>
							<span>
								{{ i18n.ts._hana._originEngagement._admin.lastFetched }}:
								<MkTime :time="row.lastFetchedAt"/>
								({{ i18n.ts._hana._originEngagement._statusShort[row.lastStatus] }})
							</span>
							<span>{{ i18n.ts._hana._originEngagement._admin.reactions }}: <b>{{ number(row.originReactionCount) }}</b> / {{ number(row.federatedReactionCount) }}</span>
							<span>{{ i18n.ts._hana._originEngagement._admin.renotes }}: <b>{{ number(row.originRenoteCount) }}</b> / {{ number(row.federatedRenoteCount) }}</span>
							<span :class="{ [$style.attention]: row.thirdPartyReactionCount > 0 }">{{ i18n.ts._hana._originEngagement._admin.thirdParty }}: {{ number(row.thirdPartyReactionCount) }}</span>
							<span>{{ i18n.ts._hana._originEngagement._admin.unregistered }}: {{ number(row.unregisteredCount) }}</span>
						</div>
						<div :class="$style.actions">
							<MkButton small rounded @click="toggleNotes(row.host)">{{ openHost === row.host ? i18n.ts._hana._originEngagement._admin.hideNotes : i18n.ts._hana._originEngagement._admin.showNotes }}</MkButton>
							<MkButton v-if="iAmAdmin" small rounded :danger="!row.ignored" @click="setIgnored(row.host, !row.ignored)">{{ row.ignored ? i18n.ts._hana._originEngagement._admin.unignore : i18n.ts._hana._originEngagement._admin.ignore }}</MkButton>
						</div>

						<div v-if="openHost === row.host" :class="$style.notes">
							<MkTab v-model="notesSort" :tabs="notesSortTabs"/>
							<MkError v-if="notesFailed && notes.length === 0" @retry="loadNotes(true)"/>
							<MkLoading v-else-if="notesLoading && notes.length === 0"/>
							<div v-for="item in notes" :key="item.noteId" :class="$style.noteRow">
								<div :class="$style.noteText">
									<MkA :to="`/notes/${item.noteId}`" class="_link">{{ item.text ?? i18n.ts._hana._originEngagement._admin.noText }}</MkA>
									<a v-if="externalUrl(item) != null" :href="externalUrl(item)!" target="_blank" rel="noopener noreferrer" :class="$style.external"><i class="ti ti-external-link"></i></a>
								</div>
								<div :class="[$style.sub, $style.numbers]">
									<span>{{ i18n.ts._hana._originEngagement._admin.reactions }}: <b>{{ number(item.originReactionCount) }}</b> / {{ number(item.federatedReactionCount) }}</span>
									<span>{{ i18n.ts._hana._originEngagement._admin.renotes }}: <b>{{ number(item.originRenoteCount) }}</b> / {{ number(item.federatedRenoteCount) }}</span>
									<span :class="{ [$style.attention]: item.thirdPartyReactionCount > 0 }">{{ i18n.ts._hana._originEngagement._admin.thirdParty }}: {{ number(item.thirdPartyReactionCount) }}</span>
									<span>{{ i18n.ts._hana._originEngagement._admin.unregistered }}: {{ number(item.unregisteredCount) }}</span>
									<span><MkTime :time="item.fetchedAt"/> ({{ i18n.ts._hana._originEngagement._statusShort[item.status] }})</span>
								</div>
							</div>
							<MkButton v-if="notesHasMore" small rounded :disabled="notesLoading" @click="loadNotes(false)">{{ i18n.ts.loadMore }}</MkButton>
						</div>
					</div>

					<MkButton v-if="hostsHasMore" rounded :disabled="hostsLoading" style="margin: 0 auto;" @click="loadHosts(false)">{{ i18n.ts.loadMore }}</MkButton>
				</div>
			</MkFolder>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import MkFolder from '@/components/MkFolder.vue';
import MkFormFooter from '@/components/MkFormFooter.vue';
import MkInfo from '@/components/MkInfo.vue';
import MkInput from '@/components/MkInput.vue';
import MkKeyValue from '@/components/MkKeyValue.vue';
import MkRadios from '@/components/MkRadios.vue';
import MkSwitch from '@/components/MkSwitch.vue';
import MkTab from '@/components/MkTab.vue';
import * as os from '@/os.js';
import number from '@/filters/number.js';
import { useForm } from '@/composables/use-form.js';
import { fetchInstance } from '@/instance.js';
import { i18n } from '@/i18n.js';
import { iAmAdmin } from '@/i.js';
import { definePage } from '@/page.js';
import { misskeyApi } from '@/utility/misskey-api.js';

type Status = Misskey.Endpoints['admin/origin-engagement/status']['res'];
type HostRow = Misskey.Endpoints['admin/origin-engagement/hosts']['res'][number];
type NoteRow = Misskey.Endpoints['admin/origin-engagement/notes']['res'][number];

const HOSTS_PAGE = 30;
const NOTES_PAGE = 20;

// admin/meta は管理者だけなので、モデレーターも読める状況 API から設定を取る
const initialStatus = await misskeyApi('admin/origin-engagement/status');

//#region 設定

const settingsForm = useForm({
	enableNoteOriginEngagement: initialStatus.enabled,
	enableNoteOriginEngagementSweep: initialStatus.sweepEnabled,
	noteOriginEngagementRankingWeight: initialStatus.rankingWeight,
}, async (state) => {
	await os.apiWithDialog('admin/update-meta', {
		enableNoteOriginEngagement: state.enableNoteOriginEngagement,
		enableNoteOriginEngagementSweep: state.enableNoteOriginEngagementSweep,
		noteOriginEngagementRankingWeight: state.noteOriginEngagementRankingWeight,
	});
	fetchInstance(true);
	loadStatus();
});

// 重みは決まった 4 つから選ぶ。API で別の値にしてあれば、それも選択肢に出す
const weightOptions = computed(() => {
	const disabled = !iAmAdmin || !settingsForm.state.enableNoteOriginEngagement;
	const options: { value: number; label: string; caption?: string; disabled: boolean }[] = [
		{ value: 0, label: i18n.ts._hana._originEngagement._admin._weights.off, disabled },
		{ value: 0.25, label: i18n.ts._hana._originEngagement._admin._weights.weak, caption: i18n.tsx._hana._originEngagement._admin.weightCaption({ n: 4 }), disabled },
		{ value: 0.5, label: i18n.ts._hana._originEngagement._admin._weights.normal, caption: i18n.tsx._hana._originEngagement._admin.weightCaption({ n: 2 }), disabled },
		{ value: 1, label: i18n.ts._hana._originEngagement._admin._weights.strong, caption: i18n.tsx._hana._originEngagement._admin.weightCaption({ n: 1 }), disabled },
	];
	const saved = status.value?.rankingWeight ?? initialStatus.rankingWeight;
	if (!options.some(option => option.value === saved)) {
		options.push({ value: saved, label: i18n.tsx._hana._originEngagement._admin._weights.custom({ value: String(saved) }), disabled });
	}
	return options;
});

//#endregion

//#region 定期取得の様子

const status = ref<Status | null>(initialStatus);
const statusFailed = ref(false);

async function loadStatus(): Promise<void> {
	statusFailed.value = false;
	try {
		const res = await misskeyApi('admin/origin-engagement/status');
		status.value = res;
		ignoredHosts.value = [...res.ignoredHosts];
	} catch {
		statusFailed.value = true;
	}
}

const lastRun = computed(() => status.value?.runs[0] ?? null);

const last24h = computed(() => {
	const since = Date.now() - 1000 * 60 * 60 * 24;
	const runs = (status.value?.runs ?? []).filter(run => new Date(run.startedAt).getTime() >= since);
	return {
		runs: runs.length,
		checked: runs.reduce((sum, run) => sum + run.checked, 0),
		requests: runs.reduce((sum, run) => sum + run.bulkRequests + run.singleRequests, 0),
		credited: runs.reduce((sum, run) => sum + run.credited, 0),
	};
});

//#endregion

//#region 信用しないサーバー

const ignoredHosts = ref<string[]>([...initialStatus.ignoredHosts]);
const newIgnoredHost = ref('');

// サーバー側と同じく、サブドメインも含めて当てはまるか（一覧に example.com とあれば example.com:8443 も含める）
function matchesIgnored(entry: string, host: string): boolean {
	const lower = host.toLowerCase();
	const suffix = `.${entry.toLowerCase()}`;
	return `.${lower}`.endsWith(suffix) || `.${lower.replace(/:\d+$/, '')}`.endsWith(suffix);
}

/** 保存できたら true。保存した一覧は、サーバーがそろえた形（小文字・xn--）で読み直す */
async function saveIgnoredHosts(next: string[]): Promise<boolean> {
	try {
		await os.apiWithDialog('admin/update-meta', { noteOriginEngagementIgnoredHosts: next });
	} catch {
		return false;
	}
	ignoredHosts.value = next;
	await loadStatus();
	loadHosts(true);
	return true;
}

async function setIgnored(host: string, ignored: boolean): Promise<void> {
	const normalized = host.trim().toLowerCase();
	if (normalized === '') return;

	if (ignored) {
		const { canceled } = await os.confirm({
			type: 'warning',
			text: i18n.tsx._hana._originEngagement._admin.ignoreConfirm({ host: normalized }),
		});
		if (canceled) return;
		if (await saveIgnoredHosts([...new Set([...ignoredHosts.value, normalized])])) newIgnoredHost.value = '';
		return;
	}

	// 親のドメインの指定で当てはまっているときは、ほかのサーバーまで戻ることを確かめてから外す
	const matched = ignoredHosts.value.filter(entry => matchesIgnored(entry, normalized));
	const parents = matched.filter(entry => entry !== normalized);
	if (parents.length > 0) {
		const { canceled } = await os.confirm({
			type: 'warning',
			text: i18n.tsx._hana._originEngagement._admin.unignoreParentConfirm({ host: normalized, entries: parents.join(', ') }),
		});
		if (canceled) return;
	}
	await saveIgnoredHosts(ignoredHosts.value.filter(entry => !matched.includes(entry)));
}

/** チップの ×: その項目だけを外す（親の項目は残す） */
async function removeIgnoredEntry(entry: string): Promise<void> {
	await saveIgnoredHosts(ignoredHosts.value.filter(x => x !== entry));
}

async function addIgnoredHost(): Promise<void> {
	await setIgnored(newIgnoredHost.value, true);
}

//#endregion

//#region サーバーごと

const hostQuery = ref('');
const hosts = ref<HostRow[]>([]);
const hostsLoading = ref(false);
const hostsFailed = ref(false);
const hostsHasMore = ref(false);
let hostsRequestId = 0;

async function loadHosts(reset: boolean): Promise<void> {
	const requestId = ++hostsRequestId;
	hostsLoading.value = true;
	hostsFailed.value = false;
	const query = hostQuery.value.trim();
	try {
		const res = await misskeyApi('admin/origin-engagement/hosts', {
			host: query === '' ? null : query,
			limit: HOSTS_PAGE,
			offset: reset ? 0 : hosts.value.length,
		});
		if (requestId !== hostsRequestId) return;
		hosts.value = reset ? res : [...hosts.value, ...res];
		hostsHasMore.value = res.length === HOSTS_PAGE;
	} catch {
		if (requestId !== hostsRequestId) return;
		if (reset) hosts.value = [];
		hostsFailed.value = true;
	} finally {
		if (requestId === hostsRequestId) hostsLoading.value = false;
	}
}

watch(hostQuery, () => {
	loadHosts(true);
});

const openHost = ref<string | null>(null);
const notesSort = ref<'recent' | 'gap'>('recent');
const notesSortTabs: { key: 'recent' | 'gap'; label: string }[] = [
	{ key: 'recent', label: i18n.ts._hana._originEngagement._admin.sortRecent },
	{ key: 'gap', label: i18n.ts._hana._originEngagement._admin.sortGap },
];
const notes = ref<NoteRow[]>([]);
const notesLoading = ref(false);
const notesFailed = ref(false);
const notesHasMore = ref(false);
let notesRequestId = 0;

async function loadNotes(reset: boolean): Promise<void> {
	const host = openHost.value;
	if (host == null) return;
	const requestId = ++notesRequestId;
	if (reset) notes.value = [];
	notesLoading.value = true;
	notesFailed.value = false;
	try {
		const res = await misskeyApi('admin/origin-engagement/notes', {
			host,
			sort: notesSort.value,
			limit: NOTES_PAGE,
			offset: reset ? 0 : notes.value.length,
		});
		if (requestId !== notesRequestId) return;
		notes.value = reset ? res : [...notes.value, ...res];
		notesHasMore.value = res.length === NOTES_PAGE;
	} catch {
		if (requestId !== notesRequestId) return;
		notesFailed.value = true;
	} finally {
		if (requestId === notesRequestId) notesLoading.value = false;
	}
}

function toggleNotes(host: string): void {
	openHost.value = openHost.value === host ? null : host;
}

watch([openHost, notesSort], () => {
	loadNotes(true);
});

// 発信元のページへのリンク（https のものだけ）
function externalUrl(item: NoteRow): string | null {
	const url = item.url ?? item.uri;
	return url != null && url.startsWith('https://') ? url : null;
}

//#endregion

loadHosts(true);

const headerActions = computed(() => [{
	icon: 'ti ti-refresh',
	text: i18n.ts.reload,
	handler: () => {
		loadStatus();
		loadHosts(true);
		if (openHost.value != null) loadNotes(true);
	},
}]);

definePage(() => ({
	title: i18n.ts._hana._originEngagement._admin.title,
	icon: 'ti ti-world-download',
}));
</script>

<style lang="scss" module>
.sub {
	font-size: 0.85em;
	opacity: 0.75;
}

.subHead {
	font-weight: bold;
	margin-bottom: 4px;
}

.keyValues {
	display: grid;
	grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
	gap: 12px;
}

.skippedRow {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	gap: 0 8px;
	padding: 2px 0;
}

.ignoredBox {
	padding: 12px;
	border: solid 1px var(--MI_THEME-divider);
	border-radius: 8px;
}

.chips {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
	margin-top: 8px;
}

.chip {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	padding: 2px 8px;
	border-radius: 999px;
	background: var(--MI_THEME-buttonBg);
	font-size: 0.9em;
}

.chipRemove {
	opacity: 0.7;

	&:hover {
		opacity: 1;
	}
}

.addRow {
	display: flex;
	align-items: flex-end;
	gap: 8px;
	margin-top: 8px;
}

.hostRow {
	padding: 12px 0;
	border-top: solid 0.5px var(--MI_THEME-divider);
}

.hostHead {
	display: flex;
	align-items: center;
	gap: 8px;
}

.hostName {
	font-weight: bold;
	overflow-wrap: anywhere;
}

.badge {
	padding: 1px 6px;
	border-radius: 4px;
	background: var(--MI_THEME-warn);
	color: var(--MI_THEME-fgOnAccent);
	font-size: 0.75em;
	white-space: nowrap;
}

.numbers {
	display: flex;
	flex-wrap: wrap;
	gap: 2px 16px;
	margin-top: 4px;
	font-size: 0.9em;
}

.attention {
	color: var(--MI_THEME-warn);
}

.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	margin-top: 8px;
}

.notes {
	display: flex;
	flex-direction: column;
	gap: 8px;
	margin-top: 12px;
	padding-left: 12px;
	border-left: solid 2px var(--MI_THEME-divider);
}

.noteRow {
	padding: 6px 0;
}

.noteText {
	display: flex;
	align-items: baseline;
	gap: 6px;
	overflow-wrap: anywhere;
}

.external {
	flex-shrink: 0;
	opacity: 0.7;
}
</style>
