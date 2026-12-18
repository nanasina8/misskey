#!/usr/bin/env node

/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

/*
 * 「発信元の反応」（他のサーバーの投稿のリアクション・リノートを発信元から取る機能）の様子を、API だけで確かめる。
 *
 * 読むだけで、サーバーの状態は何も変えない。使う API は admin/origin-engagement/health の 1 つ
 * （サーバー側で 30 秒に 1 回だけ集計する。DB やサーバーには直接つながない）。
 *
 * 用意するもの:
 *   モデレーターか管理者のアカウントで、アクセストークンを 1 つ発行する
 *   （設定 → サービス連携 → アクセストークンの発行。権限は「発信元の反応の内訳と取得状況を見る」
 *    = read:admin:origin-engagement だけでよい）。
 *   トークンはファイルに 1 行で置く（リポジトリに入れない。例: _local/secrets/origin-monitor.token）。
 *
 * 使い方:
 *   node scripts/hanami-origin-engagement-monitor.mjs --url https://example.com --token-file <ファイル>
 *   node scripts/hanami-origin-engagement-monitor.mjs --url https://example.com --token-file <ファイル> --json
 *
 *   --url         サーバーの URL（環境変数 MISSKEY_URL でもよい）
 *   --token-file  トークンを置いたファイル（環境変数 MISSKEY_TOKEN に直接入れてもよい）
 *   --json        集計の JSON をそのまま出す（記録を取っておいて、あとで比べるとき用）
 *   --timeout     待つ秒数（既定 60）
 *
 * 終了コード:
 *   0  問題なし（お知らせだけのときも 0）
 *   1  注意（warn）がある
 *   2  異常（error）がある
 *   3  確かめられなかった（つながらない・トークンが違う・権限が無い・機能が入っていない）
 *
 * 見つける問題（サーバー側の NoteOriginEngagementHealthService が条件で判定する）:
 *   定期取得が動いていない／取りきれない回が続く／数を取れていない投稿が多い／発信元への問い合わせの失敗が多い／
 *   誰が反応したかの一覧を取れていない・失敗している投稿が多い／人気の投稿で一覧に出せる人が少ない／
 *   知らない人の登録の失敗が多い・上限に届いている・登録待ちが多い
 */

import fs from 'node:fs';

const EXIT = { ok: 0, warn: 1, error: 2, unknown: 3 };

function parseArgs(argv) {
	const args = { url: process.env.MISSKEY_URL ?? null, tokenFile: null, json: false, timeout: 60 };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--url') args.url = argv[++i] ?? null;
		else if (arg === '--token-file') args.tokenFile = argv[++i] ?? null;
		else if (arg === '--json') args.json = true;
		else if (arg === '--timeout') args.timeout = Number(argv[++i]);
		else if (arg === '--help' || arg === '-h') args.help = true;
		else throw new Error(`知らない指定です: ${arg}`);
	}
	return args;
}

function usage() {
	console.error('使い方: node scripts/hanami-origin-engagement-monitor.mjs --url <サーバーの URL> --token-file <トークンのファイル> [--json] [--timeout 秒]');
}

/** 確かめられなかったときの終わり方（理由を 1 行で出す。トークンは出さない） */
function fail(message) {
	console.error(`確かめられませんでした: ${message}`);
	process.exit(EXIT.unknown);
}

const num = value => Number(value ?? 0).toLocaleString('ja-JP');
const pct = ratio => ratio == null ? '対象なし' : `${Math.round(ratio * 100)}%`;
/** 時刻は東京時間で出す */
const jst = iso => iso == null ? 'なし' : `${new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })} JST`;

const SEVERITY_LABELS = { ok: '正常', info: 'お知らせ', warn: '注意', error: '異常' };

const FAILURE_LABELS = {
	gone: 'もう居ない',
	refused: '断られた',
	rateLimited: '頼みすぎと言われた',
	temporary: '一時的な失敗',
	invalid: '中身がおかしい',
	noLookup: '場所が分からない',
};

const PAUSE_LABELS = {
	refused: '断られた',
	rateLimited: '頼みすぎと言われた',
	unreachable: 'つながらない',
	failing: '登録できない答えが続いた',
};

/** 見つかった問題を 1 行の文にする（管理画面の「いまの様子」と同じ内容） */
function issueText(issue) {
	const value = issue.value;
	const threshold = issue.threshold;
	switch (issue.code) {
		case 'disabled': return '機能を止めています。';
		case 'sweepDisabled': return '裏の定期取得を止めています（詳細を開いたとき・カーソルを乗せたときだけ取得）。';
		case 'sweepNotRunning': return value == null
			? '裏の定期取得がまだ 1 度も動いていません。'
			: `裏の定期取得が ${num(threshold)} 分以上動いていません（最後に動いてから ${num(value)} 分）。`;
		case 'sweepTruncated': return `定期取得が、上限・時間切れで取りきれない回が続いています（直近 6 時間の ${pct(value)}）。`;
		case 'statsBehind': return `このサーバーに反応が届いている投稿のうち、発信元の数を取れているのは ${pct(value)} です（目安 ${pct(threshold)} 以上）。`;
		case 'requestFailures': return `発信元への問い合わせの失敗が多くなっています（直近 24 時間の ${pct(value)}）。`;
		case 'listSweepOff': return '誰が反応したかの一覧は、裏では取らない設定です。';
		case 'listsWaiting': return `誰が反応したかの一覧を、まだ取れていない投稿が多くなっています（対象の ${pct(value)}）。`;
		case 'listErrors': return `誰が反応したかの一覧の取得に、失敗している投稿が多くなっています（対象の ${pct(value)}）。`;
		case 'popularListedLow': return `人気の投稿で、表示している数のうち一覧に出せる人が ${pct(value)} にとどまっています（目安 ${pct(threshold)} 以上）。`;
		case 'onDemandDeclined': return `投稿を開いた・カーソルを乗せたときの取得を、直近 24 時間で ${num(value)} 回見送りました（回数の上限か、混雑のため）。`;
		case 'registrationOff': return '一覧に出てきた知らない人を、登録しない設定です。';
		case 'registrationFailing': return `知らない人の登録の失敗が多くなっています（直近 24 時間で、登録できたのは ${pct(value)}）。`;
		case 'registrationCapReached': return '新しく登録する人数が、24 時間の上限に届いています。';
		case 'registrationBacklog': return `登録を待つ人が ${num(value)} 人います（今の上限では 1 週間たっても登録しきれません）。`;
		default: return `${issue.code}（値 ${value ?? 'なし'}・境目 ${threshold ?? 'なし'}）`;
	}
}

function printSummary(health) {
	const { settings, sweep, stats, lists, people, popular, onDemand } = health;
	const lines = [];

	lines.push(`発信元の反応の様子: ${SEVERITY_LABELS[health.severity] ?? health.severity}（集計 ${jst(health.generatedAt)}）`);
	lines.push('');

	if (health.issues.length === 0) {
		lines.push('問題は見つかっていません。');
	} else {
		lines.push('見つかったこと:');
		for (const issue of health.issues) {
			lines.push(`- [${SEVERITY_LABELS[issue.severity] ?? issue.severity}] ${issueText(issue)}`);
		}
	}
	lines.push('');

	lines.push('設定:');
	lines.push(`- 機能 ${settings.enabled ? 'オン' : 'オフ'}・定期取得 ${settings.sweepEnabled ? 'オン' : 'オフ'}・連合 ${settings.federationEnabled ? 'オン' : 'オフ'}`);
	lines.push(`- 裏で一覧を取る投稿: ${settings.listThreshold > 0 ? `反応 ${num(settings.listThreshold)} 件以上` : '取らない'}`);
	lines.push(`- 新しく登録する人数の上限（24 時間）: ${settings.dailyNewUsers > 0 ? `${num(settings.dailyNewUsers)} 人` : '登録しない'}`);
	lines.push(`- 一覧を残す期間: ${settings.listRetentionDays > 0 ? `${num(settings.listRetentionDays)} 日` : '消さない'}`);
	lines.push(`- はなみTL の人気に使う重み: ${settings.rankingWeight}・信用しないサーバー ${num(settings.ignoredHostCount)} 件`);
	lines.push('');

	lines.push('定期取得（30 分ごと）:');
	lines.push(`- 最後に動いた時刻: ${jst(sweep.lastFinishedAt)}${sweep.minutesSinceLastRun != null ? `（${num(sweep.minutesSinceLastRun)} 分前・${num(sweep.lastDurationSec)} 秒かかった）` : ''}`);
	lines.push(`- 24 時間: ${num(sweep.runs24h)} 回（数を取りきれなかった回 ${num(sweep.truncatedRuns24h)}・一覧を取りきれなかった回 ${num(sweep.listTruncatedRuns24h)}）`);
	lines.push(`- 24 時間の発信元への問い合わせ: ${num(sweep.requests24h)} 回（失敗 ${num(sweep.failedRequests24h)}）`);
	lines.push(`- 定期取得から外しているサーバー: ${num(sweep.skippedHostCount)} 件`);
	if (onDemand != null) {
		lines.push(`- 開いた・乗せたときの取得を見送った回数（24 時間）: 一覧 ${num(onDemand.listDeclinedBudget24h)}（回数の上限）・${num(onDemand.listDeclinedBusy24h)}（混雑）、数 ${num(onDemand.statsDeclinedBudget24h)}（回数の上限）`);
	}
	lines.push('');

	lines.push('取れている割合:');
	lines.push(`- 発信元の数: ${pct(stats.coverage)}（${num(stats.fetched)} / ${num(stats.eligible)} 件。投稿から 2〜48 時間で、このサーバーに反応が届いている投稿）`);
	lines.push(`- 誰が反応したかの一覧: ${lists.targets > 0 ? pct(lists.done / lists.targets) : '対象なし'}（${num(lists.done)} / ${num(lists.targets)} 件・待ち ${num(lists.waiting)}・失敗 ${num(lists.error)}）`);
	lines.push(`- 一覧の行に人を結び付けられた割合（7 日）: リアクション ${lists.reactionRows > 0 ? pct(lists.reactionRowsLinked / lists.reactionRows) : '対象なし'}（${num(lists.reactionRowsLinked)} / ${num(lists.reactionRows)} 行）・リノート ${lists.renoteRows > 0 ? pct(lists.renoteRowsLinked / lists.renoteRows) : '対象なし'}（${num(lists.renoteRowsLinked)} / ${num(lists.renoteRows)} 行）`);
	lines.push(`- 24 時間に取った一覧: ${num(lists.synced24h)} 件（失敗 ${num(lists.failed24h)}・${num(lists.rows24h)} 行）`);
	lines.push(`- 人気の投稿で一覧に出せる人: ${pct(popular.ratio)}（表示の数 ${num(popular.displayedReactions)} のうち ${num(popular.listedUsers)} 人・${num(popular.checked)} 件・一覧が未取得 ${num(popular.withoutList)} 件）`);
	lines.push('');

	lines.push('人の登録:');
	lines.push(`- まだ登録できていない人: ${num(people.pendingActors)} 人`);
	lines.push(`- 24 時間: できた ${num(people.registered24h)}・できなかった ${num(people.failed24h)}（上限 ${num(people.dailyCap)} 人のうち ${num(people.attempts24h)} 人を試した）・後から結び付けた行 ${num(people.linkedRows24h)}`);
	const failures = Object.entries(people.failures24h ?? {}).filter(([, count]) => count > 0);
	if (failures.length > 0) {
		lines.push(`- できなかった理由: ${failures.map(([reason, count]) => `${FAILURE_LABELS[reason] ?? reason} ${num(count)}`).join('・')}`);
	}
	if (people.pausedHosts.length > 0) {
		lines.push(`- 登録を休んでいるサーバー: ${people.pausedHosts.map(x => `${x.host}（${PAUSE_LABELS[x.reason] ?? x.reason}・${jst(x.until)} まで）`).join('、')}`);
	}
	if (people.failingHosts.length > 0) {
		lines.push(`- 失敗の多いサーバー: ${people.failingHosts.map(x => `${x.host}（${FAILURE_LABELS[x.reason] ?? x.reason} ${num(x.count)}）`).join('、')}`);
	}

	if (popular.worst.length > 0) {
		lines.push('');
		lines.push('表示の数と、一覧に出せる人の差が大きい投稿:');
		for (const note of popular.worst) {
			lines.push(`- ${note.noteId}（${note.host}）: 表示 ${num(note.displayed)}・一覧 ${num(note.listed)} 人・未登録 ${num(note.unlinked)} 人${note.listStatus == null || note.listStatus === 'none' ? '・一覧は未取得' : ''}`);
		}
	}

	console.log(lines.join('\n'));
}

async function main() {
	let args;
	try {
		args = parseArgs(process.argv.slice(2));
	} catch (err) {
		console.error(err.message);
		usage();
		process.exit(EXIT.unknown);
	}
	if (args.help) {
		usage();
		process.exit(0);
	}
	if (args.url == null || args.url === '') {
		usage();
		fail('サーバーの URL がありません（--url か、環境変数 MISSKEY_URL）。');
	}
	if (!Number.isFinite(args.timeout) || args.timeout <= 0) fail('--timeout は秒数で指定してください。');

	let token = process.env.MISSKEY_TOKEN ?? null;
	if (args.tokenFile != null) {
		try {
			token = fs.readFileSync(args.tokenFile, 'utf8').trim();
		} catch (err) {
			fail(`トークンのファイルを読めません（${err.code ?? err.message}）。`);
		}
	}
	if (token == null || token === '') {
		usage();
		fail('トークンがありません（--token-file か、環境変数 MISSKEY_TOKEN）。');
	}

	let endpoint;
	try {
		endpoint = new URL('/api/admin/origin-engagement/health', args.url);
	} catch {
		fail('サーバーの URL の形がおかしいです。');
	}
	if (endpoint.protocol !== 'https:' && endpoint.hostname !== 'localhost' && endpoint.hostname !== '127.0.0.1') {
		fail('トークンを送るので、https の URL を指定してください。');
	}

	let res;
	try {
		res = await fetch(endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
			body: '{}',
			signal: AbortSignal.timeout(args.timeout * 1000),
		});
	} catch (err) {
		fail(`サーバーにつながりません（${err.name === 'TimeoutError' ? '時間切れ' : err.cause?.code ?? err.message}）。`);
	}

	const text = await res.text();
	if (!res.ok) {
		let code = null;
		try {
			code = JSON.parse(text)?.error?.code ?? null;
		} catch {
			// JSON でない答え（途中の代理サーバーのエラーページなど）
		}
		if (res.status === 401 || code === 'CREDENTIAL_REQUIRED' || code === 'AUTHENTICATION_FAILED') fail('トークンが正しくありません（401）。');
		if (res.status === 403) fail(`権限がありません（403 ${code ?? ''}）。モデレーターか管理者のアカウントで、read:admin:origin-engagement の権限を付けたトークンが要ります。`);
		if (res.status === 404) fail('このサーバーには、まだこの API がありません（デプロイ前の版）。');
		if (res.status === 429) fail('頼みすぎと言われました（429）。少し待ってからやり直してください。');
		fail(`サーバーが ${res.status} を返しました（${code ?? '理由不明'}）。`);
	}

	let health;
	try {
		health = JSON.parse(text);
	} catch {
		fail('サーバーの答えを JSON として読めませんでした。');
	}
	if (health == null || typeof health.severity !== 'string' || !Array.isArray(health.issues)) {
		fail('サーバーの答えの形が、思っていたものと違います。');
	}

	if (args.json) {
		console.log(JSON.stringify(health, null, 2));
	} else {
		printSummary(health);
	}

	process.exit(health.severity === 'error' ? EXIT.error : health.severity === 'warn' ? EXIT.warn : EXIT.ok);
}

await main();
