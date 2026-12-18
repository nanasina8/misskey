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
				<template #icon><i class="ti ti-activity"></i></template>
				<template #label>{{ i18n.ts._hana._originEngagement._admin.health }}</template>
				<template v-if="health != null" #suffix>{{ i18n.ts._hana._originEngagement._admin._severity[health.severity] }}</template>

				<MkLoading v-if="health == null && !healthFailed"/>
				<MkError v-else-if="health == null" @retry="loadHealth"/>
				<div v-else class="_gaps_s">
					<MkInfo v-if="health.issues.length === 0">{{ i18n.ts._hana._originEngagement._admin.noIssues }}</MkInfo>
					<MkInfo v-for="issue in health.issues" :key="issue.code" :warn="issue.severity !== 'info'">
						<b v-if="issue.severity !== 'info'">{{ i18n.ts._hana._originEngagement._admin._severity[issue.severity] }}: </b>{{ issueText(issue) }}
					</MkInfo>

					<div :class="$style.keyValues">
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.statsCoverage }}</template>
							<template #value>
								<div v-if="health.stats.coverage != null">{{ i18n.tsx._hana._originEngagement._admin.statsCoverageValue({ ratio: percent(health.stats.coverage), fetched: number(health.stats.fetched), eligible: number(health.stats.eligible) }) }}</div>
								<div v-else>{{ i18n.ts._hana._originEngagement._admin.noData }}</div>
								<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.statsCoverageCaption }}</div>
							</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.listCoverage }}</template>
							<template #value>
								<div v-if="health.lists.targets > 0">{{ i18n.tsx._hana._originEngagement._admin.listCoverageValue({ ratio: percent(health.lists.done / health.lists.targets), done: number(health.lists.done), targets: number(health.lists.targets), waiting: number(health.lists.waiting), error: number(health.lists.error) }) }}</div>
								<div v-else>{{ i18n.ts._hana._originEngagement._admin.noData }}</div>
								<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.listCoverageCaption }}</div>
							</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.popularListed }}</template>
							<template #value>
								<div v-if="health.popular.ratio != null">{{ i18n.tsx._hana._originEngagement._admin.popularListedValue({ ratio: percent(health.popular.ratio), displayed: number(health.popular.displayedReactions), listed: number(health.popular.listedUsers), checked: number(health.popular.checked) }) }}</div>
								<div v-else>{{ i18n.ts._hana._originEngagement._admin.noData }}</div>
								<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.popularListedCaption }}</div>
							</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.pendingActors }}</template>
							<template #value>
								<div>{{ i18n.tsx._hana._originEngagement._admin.pendingActorsValue({ n: number(health.people.pendingActors) }) }}</div>
								<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.pendingActorsCaption }}</div>
							</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.registration24h }}</template>
							<template #value>{{ i18n.tsx._hana._originEngagement._admin.registration24hValue({ registered: number(health.people.registered24h), failed: number(health.people.failed24h), cap: number(health.people.dailyCap), attempts: number(health.people.attempts24h) }) }}</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.linked24h }}</template>
							<template #value>{{ number(health.people.linkedRows24h) }}</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.requests24h }}</template>
							<template #value>{{ i18n.tsx._hana._originEngagement._admin.requests24hValue({ requests: number(health.sweep.requests24h), failed: number(health.sweep.failedRequests24h) }) }}</template>
						</MkKeyValue>
						<MkKeyValue>
							<template #key>{{ i18n.ts._hana._originEngagement._admin.declined24h }}</template>
							<template #value>
								<div>{{ i18n.tsx._hana._originEngagement._admin.declined24hValue({ lists: number(health.onDemand.listDeclinedBudget24h + health.onDemand.listDeclinedBusy24h), stats: number(health.onDemand.statsDeclinedBudget24h) }) }}</div>
								<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.declined24hCaption }}</div>
							</template>
						</MkKeyValue>
					</div>

					<div v-if="failureReasons.length > 0">
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.failureReasons }}</div>
						<div :class="$style.numbers">
							<span v-for="item in failureReasons" :key="item.reason">{{ i18n.ts._hana._originEngagement._admin._failureReasons[item.reason] }}: {{ number(item.count) }}</span>
						</div>
					</div>

					<div v-if="health.people.pausedHosts.length > 0">
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.pausedHosts }}</div>
						<div v-for="paused in health.people.pausedHosts" :key="paused.host" :class="$style.skippedRow">
							<MkA :to="`/instance-info/${paused.host}`" class="_link">{{ paused.host }}</MkA>
							<span :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin._pauseReasons[paused.reason] }}</span>
							<I18n :src="i18n.ts._hana._originEngagement._admin.until" tag="span" :class="$style.sub">
								<template #time><MkTime :time="paused.until"/></template>
							</I18n>
						</div>
					</div>

					<div v-if="health.people.failingHosts.length > 0">
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.failingHosts }}</div>
						<div v-for="failing in health.people.failingHosts" :key="`${failing.host}:${failing.reason}`" :class="$style.skippedRow">
							<MkA :to="`/instance-info/${failing.host}`" class="_link">{{ failing.host }}</MkA>
							<span :class="$style.sub">{{ i18n.tsx._hana._originEngagement._admin.failingHostValue({ reason: failureReasonLabel(failing.reason), count: number(failing.count) }) }}</span>
						</div>
					</div>

					<div v-if="health.popular.worst.length > 0">
						<div :class="$style.subHead">{{ i18n.ts._hana._originEngagement._admin.worstNotes }}</div>
						<div v-for="worst in health.popular.worst" :key="worst.noteId" :class="$style.skippedRow">
							<MkA :to="`/notes/${worst.noteId}`" class="_link">{{ worst.host }}</MkA>
							<span :class="$style.sub">{{ i18n.tsx._hana._originEngagement._admin.worstNoteValue({ displayed: number(worst.displayed), listed: number(worst.listed), unlinked: number(worst.unlinked) }) }}</span>
							<span v-if="worst.listStatus == null || worst.listStatus === 'none'" :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.listNotFetched }}</span>
						</div>
					</div>

					<div :class="$style.sub">{{ i18n.ts._hana._originEngagement._admin.healthDescription }}</div>
				</div>
			</MkFolder>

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
					<MkSelect v-model="settingsForm.state.noteOriginEngagementListThreshold" :items="listThresholdItems" :disabled="settingsDisabled || !settingsForm.state.enableNoteOriginEngagementSweep">
						<template #label>{{ i18n.ts._hana._originEngagement._admin.listThreshold }}<span v-if="settingsForm.modifiedStates.noteOriginEngagementListThreshold" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement._admin.listThresholdDescription }}</template>
					</MkSelect>
					<MkSelect v-model="settingsForm.state.noteOriginEngagementDailyNewUsers" :items="dailyNewUsersItems" :disabled="settingsDisabled">
						<template #label>{{ i18n.ts._hana._originEngagement._admin.dailyNewUsers }}<span v-if="settingsForm.modifiedStates.noteOriginEngagementDailyNewUsers" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement._admin.dailyNewUsersDescription }}</template>
					</MkSelect>
					<MkSelect v-model="settingsForm.state.noteOriginEngagementListRetentionDays" :items="listRetentionItems" :disabled="settingsDisabled">
						<template #label>{{ i18n.ts._hana._originEngagement._admin.listRetention }}<span v-if="settingsForm.modifiedStates.noteOriginEngagementListRetentionDays" class="_modified">{{ i18n.ts.modified }}</span></template>
						<template #caption>{{ i18n.ts._hana._originEngagement._admin.listRetentionDescription }}</template>
					</MkSelect>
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
					<MkInfo v-if="lastRun?.listsTruncated" warn>{{ i18n.ts._hana._originEngagement._admin.listsTruncated }}</MkInfo>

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
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runLists }}</template>
								<template #value>{{ i18n.tsx._hana._originEngagement._admin.runListsValue({ due: number(lastRun.listsDue), synced: number(lastRun.listsSynced), failed: number(lastRun.listsFailed), requests: number(lastRun.listRequests), rows: number(lastRun.listRows) }) }}</template>
							</MkKeyValue>
							<MkKeyValue>
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runPeople }}</template>
								<template #value>{{ i18n.tsx._hana._originEngagement._admin.runPeopleValue({ attempted: number(lastRun.peopleAttempted), registered: number(lastRun.peopleRegistered), failed: number(lastRun.peopleFailed), linked: number(lastRun.peopleLinked) }) }}</template>
							</MkKeyValue>
							<MkKeyValue v-if="lastRun.expiredLists > 0">
								<template #key>{{ i18n.ts._hana._originEngagement._admin.runExpired }}</template>
								<template #value>{{ number(lastRun.expiredLists) }}</template>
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
import MkSelect from '@/components/MkSelect.vue';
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
type Health = Misskey.Endpoints['admin/origin-engagement/health']['res'];
type HealthIssue = Health['issues'][number];
type FailureReason = keyof Health['people']['failures24h'];
type HostRow = Misskey.Endpoints['admin/origin-engagement/hosts']['res'][number];
type NoteRow = Misskey.Endpoints['admin/origin-engagement/notes']['res'][number];

const HOSTS_PAGE = 30;
const NOTES_PAGE = 20;

// admin/meta は管理者だけなので、モデレーターも読める状況 API から設定を取る
const initialStatus = await misskeyApi('admin/origin-engagement/status');

//#region 設定

type Settings = {
	enableNoteOriginEngagement: boolean;
	enableNoteOriginEngagementSweep: boolean;
	noteOriginEngagementRankingWeight: number;
	noteOriginEngagementListThreshold: number;
	noteOriginEngagementDailyNewUsers: number;
	noteOriginEngagementListRetentionDays: number;
};

function settingsOf(source: Status): Settings {
	return {
		enableNoteOriginEngagement: source.enabled,
		enableNoteOriginEngagementSweep: source.sweepEnabled,
		noteOriginEngagementRankingWeight: source.rankingWeight,
		noteOriginEngagementListThreshold: source.listThreshold,
		noteOriginEngagementDailyNewUsers: source.dailyNewUsers,
		noteOriginEngagementListRetentionDays: source.listRetentionDays,
	};
}

const settingsForm = useForm(settingsOf(initialStatus), async (state) => {
	// 変えた項目だけを送る（このページを開いている間に、ほかの所で変えられた項目を、古い値で上書きしない）
	const saved: Settings = settingsForm.savedState;
	const changed: Partial<Settings> = {};
	for (const key of Object.keys(state) as (keyof Settings)[]) {
		if (state[key] !== saved[key]) Object.assign(changed, { [key]: state[key] });
	}
	await os.apiWithDialog('admin/update-meta', changed);
	fetchInstance(true);
	loadStatus();
	loadHealth();
});

/**
 * 読み直した設定を、フォームに映す。
 * 変えている途中の項目は入力を残し、比べる元の値だけを合わせる（「変更あり」の印と、保存で送る項目が正しくなる）。
 */
function applySettings(source: Status): void {
	const state: Settings = settingsForm.state;
	const saved: Settings = settingsForm.savedState;
	const latest = settingsOf(source);
	for (const key of Object.keys(latest) as (keyof Settings)[]) {
		const editing = state[key] !== saved[key];
		Object.assign(saved, { [key]: latest[key] });
		if (!editing) Object.assign(state, { [key]: latest[key] });
	}
}

const settingsDisabled = computed(() => !iAmAdmin || !settingsForm.state.enableNoteOriginEngagement);

// 決まった値から選ぶ。API で別の値にしてあれば、それも選択肢に出す
function withSaved(items: { value: number; label: string }[], saved: number, label: (value: number) => string): { value: number; label: string }[] {
	return items.some(item => item.value === saved) ? items : [...items, { value: saved, label: label(saved) }];
}

const listThresholdItems = computed(() => {
	const t = i18n.tsx._hana._originEngagement._admin._listThresholds;
	return withSaved([
		{ value: 0, label: i18n.ts._hana._originEngagement._admin._listThresholds.off },
		{ value: 30, label: t.n({ n: 30 }) },
		{ value: 20, label: t.n({ n: 20 }) },
		{ value: 10, label: t.standard({ n: 10 }) },
		{ value: 5, label: t.n({ n: 5 }) },
		{ value: 1, label: i18n.ts._hana._originEngagement._admin._listThresholds.any },
	], status.value?.listThreshold ?? initialStatus.listThreshold, value => t.n({ n: number(value) }));
});

const dailyNewUsersItems = computed(() => {
	const t = i18n.tsx._hana._originEngagement._admin._dailyNewUsers;
	return withSaved([
		{ value: 0, label: i18n.ts._hana._originEngagement._admin._dailyNewUsers.off },
		{ value: 300, label: t.n({ n: number(300) }) },
		{ value: 1000, label: t.standard({ n: number(1000) }) },
		{ value: 3000, label: t.n({ n: number(3000) }) },
		{ value: 10000, label: t.n({ n: number(10000) }) },
	], status.value?.dailyNewUsers ?? initialStatus.dailyNewUsers, value => t.n({ n: number(value) }));
});

const listRetentionItems = computed(() => {
	const t = i18n.tsx._hana._originEngagement._admin._listRetention;
	return withSaved([
		{ value: 30, label: t.standard({ n: 30 }) },
		{ value: 90, label: t.n({ n: 90 }) },
		{ value: 365, label: t.n({ n: 365 }) },
		{ value: 0, label: i18n.ts._hana._originEngagement._admin._listRetention.forever },
	], status.value?.listRetentionDays ?? initialStatus.listRetentionDays, value => t.n({ n: number(value) }));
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

//#region いまの様子

const health = ref<Health | null>(null);
const healthFailed = ref(false);

async function loadHealth(): Promise<void> {
	healthFailed.value = false;
	try {
		health.value = await misskeyApi('admin/origin-engagement/health');
	} catch {
		healthFailed.value = true;
	}
}

function percent(ratio: number): string {
	return `${Math.round(ratio * 100)}%`;
}

/** 見つかった問題を、値を入れた文にする（割合の問題は % に直す） */
function issueText(issue: HealthIssue): string {
	const t = i18n.tsx._hana._originEngagement._admin._issues;
	const ts = i18n.ts._hana._originEngagement._admin._issues;
	const value = issue.value ?? 0;
	const threshold = issue.threshold ?? 0;
	switch (issue.code) {
		case 'sweepNotRunning': return issue.value == null ? ts.sweepNeverRan : t.sweepNotRunning({ value: number(value), threshold: number(threshold) });
		case 'sweepTruncated': return t.sweepTruncated({ value: percent(value) });
		case 'statsBehind': return t.statsBehind({ value: percent(value), threshold: percent(threshold) });
		case 'requestFailures': return t.requestFailures({ value: percent(value) });
		case 'listsWaiting': return t.listsWaiting({ value: percent(value) });
		case 'listErrors': return t.listErrors({ value: percent(value) });
		case 'popularListedLow': return t.popularListedLow({ value: percent(value), threshold: percent(threshold) });
		case 'onDemandDeclined': return t.onDemandDeclined({ value: number(value) });
		case 'registrationFailing': return t.registrationFailing({ value: percent(value) });
		case 'registrationBacklog': return t.registrationBacklog({ value: number(value) });
		default: return ts[issue.code];
	}
}

const failureReasons = computed(() => {
	const failures = health.value?.people.failures24h;
	if (failures == null) return [];
	return (Object.keys(failures) as FailureReason[])
		.map(reason => ({ reason, count: failures[reason] }))
		.filter(item => item.count > 0);
});

function failureReasonLabel(reason: string): string {
	const labels: Record<string, string> = i18n.ts._hana._originEngagement._admin._failureReasons;
	return labels[reason] ?? reason;
}

//#endregion

//#region 定期取得の様子

const status = ref<Status | null>(initialStatus);
const statusFailed = ref(false);

async function loadStatus(): Promise<void> {
	statusFailed.value = false;
	try {
		const res = await misskeyApi('admin/origin-engagement/status');
		status.value = res;
		applySettings(res);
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
loadHealth();

const headerActions = computed(() => [{
	icon: 'ti ti-refresh',
	text: i18n.ts.reload,
	handler: () => {
		loadStatus();
		loadHealth();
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
