/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import * as Redis from 'ioredis';
import { DI } from '@/di-symbols.js';
import { bindThis } from '@/decorators.js';

/**
 * 数える項目。
 * - origin*: 発信元の公開 API への頼みごと（数・一覧）
 * - list*: 誰が反応したかの一覧の取得
 * - *Declined*: 誰かが開いた・カーソルを乗せたときの取得を、見送った回数（Busy = 同時に進める数の上限、Budget = 1 時間あたりの回数の上限）
 * - linkedRows: もうこのサーバーに登録されていた人を、後から結び付けた行の数
 * - resolve*: 一覧に出てきた、まだ知らない人の登録
 */
export const noteOriginMetrics = [
	'originRequests',
	'originFailed',
	'listSynced',
	'listFailed',
	'listRows',
	'listDeclinedBusy',
	'listDeclinedBudget',
	'statsDeclinedBudget',
	'linkedRows',
	'resolveAttempted',
	'resolveRegistered',
	'resolveGone',
	'resolveRefused',
	'resolveRateLimited',
	'resolveTemporary',
	'resolveInvalid',
	'resolveNoLookup',
] as const;
export type NoteOriginMetric = typeof noteOriginMetrics[number];

export type NoteOriginMetricTotals = Record<NoteOriginMetric, number>;

export type NoteOriginMetricHost = {
	host: string;
	reason: string;
	count: number;
};

const BUCKET_MS = 1000 * 60 * 60;
/** 2 日分を残す（見るのは直近 24 時間） */
const BUCKET_TTL_SEC = 60 * 60 * 50;
const TOTALS_KEY = 'noteOriginEngagement:metrics';
const HOSTS_KEY = 'noteOriginEngagement:metricHosts';
/** 相手ごとの記録は、1 時間あたりこの数まで（相手が多すぎても Redis を膨らませない） */
const MAX_HOST_FIELDS = 2000;

function emptyTotals(): NoteOriginMetricTotals {
	return Object.fromEntries(noteOriginMetrics.map(x => [x, 0])) as NoteOriginMetricTotals;
}

/**
 * 発信元から反応を取る機能が動いた回数を、1 時間ごとに Redis に数える。
 * 管理 API（admin/origin-engagement/health）で直近 24 時間の様子を見るためのもの。
 * API のプロセスと定期ジョブのプロセスの両方から足すので、プロセスの中には持たない。
 */
@Injectable()
export class NoteOriginEngagementMetricsService {
	constructor(
		@Inject(DI.redis)
		private redisClient: Redis.Redis,
	) {
	}

	private bucketOf(at: number): number {
		return Math.floor(at / BUCKET_MS);
	}

	/**
	 * 数を足す。記録のための処理なので、失敗しても投げない。
	 */
	@bindThis
	public async add(counts: Partial<Record<NoteOriginMetric, number>>): Promise<void> {
		const entries = Object.entries(counts).filter((x): x is [NoteOriginMetric, number] => typeof x[1] === 'number' && x[1] !== 0);
		if (entries.length === 0) return;
		const key = `${TOTALS_KEY}:${this.bucketOf(Date.now())}`;
		const pipeline = this.redisClient.pipeline();
		for (const [field, count] of entries) pipeline.hincrby(key, field, Math.round(count));
		pipeline.expire(key, BUCKET_TTL_SEC);
		await pipeline.exec().catch(() => {});
	}

	/**
	 * 相手のサーバーごとの失敗を足す（どのサーバーで人の登録が失敗しているかを見るため）。
	 */
	@bindThis
	public async addHost(host: string, reason: string): Promise<void> {
		const key = `${HOSTS_KEY}:${this.bucketOf(Date.now())}`;
		try {
			if (await this.redisClient.hlen(key) >= MAX_HOST_FIELDS) return;
			await this.redisClient.pipeline()
				.hincrby(key, `${reason} ${host.toLowerCase()}`, 1)
				.expire(key, BUCKET_TTL_SEC)
				.exec();
		} catch {
			// 記録できなくても続ける
		}
	}

	/**
	 * 直近 hours 時間の合計（今の 1 時間の途中までを含む）。
	 */
	@bindThis
	public async readTotals(hours: number): Promise<NoteOriginMetricTotals> {
		const totals = emptyTotals();
		const current = this.bucketOf(Date.now());
		const pipeline = this.redisClient.pipeline();
		for (let i = 0; i < hours; i++) pipeline.hgetall(`${TOTALS_KEY}:${current - i}`);
		const results = await pipeline.exec();
		for (const [err, value] of results ?? []) {
			if (err != null || value == null) continue;
			for (const [field, count] of Object.entries(value as Record<string, string>)) {
				if (field in totals) totals[field as NoteOriginMetric] += Number(count) || 0;
			}
		}
		return totals;
	}

	/**
	 * 直近 hours 時間の、1 時間ごとの数（古い順。今の 1 時間は途中まで）。
	 */
	@bindThis
	public async readSeries(hours: number): Promise<{ startedAt: Date; totals: NoteOriginMetricTotals }[]> {
		const current = this.bucketOf(Date.now());
		const pipeline = this.redisClient.pipeline();
		for (let i = hours - 1; i >= 0; i--) pipeline.hgetall(`${TOTALS_KEY}:${current - i}`);
		const results = await pipeline.exec();
		return (results ?? []).map(([err, value], index) => {
			const totals = emptyTotals();
			if (err == null && value != null) {
				for (const [field, count] of Object.entries(value as Record<string, string>)) {
					if (field in totals) totals[field as NoteOriginMetric] += Number(count) || 0;
				}
			}
			return { startedAt: new Date((current - (hours - 1) + index) * BUCKET_MS), totals };
		});
	}

	/**
	 * 直近 hours 時間の、ある項目だけの合計（上限の判定に使う）。
	 */
	@bindThis
	public async readTotal(metric: NoteOriginMetric, hours: number): Promise<number> {
		const current = this.bucketOf(Date.now());
		const pipeline = this.redisClient.pipeline();
		for (let i = 0; i < hours; i++) pipeline.hget(`${TOTALS_KEY}:${current - i}`, metric);
		const results = await pipeline.exec();
		let sum = 0;
		for (const [err, value] of results ?? []) {
			if (err == null && value != null) sum += Number(value) || 0;
		}
		return sum;
	}

	/**
	 * 直近 hours 時間の、相手ごと・理由ごとの失敗の数（多い順）。
	 */
	@bindThis
	public async readHosts(hours: number, limit: number): Promise<NoteOriginMetricHost[]> {
		const current = this.bucketOf(Date.now());
		const pipeline = this.redisClient.pipeline();
		for (let i = 0; i < hours; i++) pipeline.hgetall(`${HOSTS_KEY}:${current - i}`);
		const results = await pipeline.exec();
		const counts = new Map<string, number>();
		for (const [err, value] of results ?? []) {
			if (err != null || value == null) continue;
			for (const [field, count] of Object.entries(value as Record<string, string>)) {
				counts.set(field, (counts.get(field) ?? 0) + (Number(count) || 0));
			}
		}
		return [...counts.entries()]
			.map(([field, count]) => {
				const at = field.indexOf(' ');
				return { reason: field.slice(0, at), host: field.slice(at + 1), count };
			})
			.sort((a, b) => b.count - a.count || a.host.localeCompare(b.host))
			.slice(0, limit);
	}
}
