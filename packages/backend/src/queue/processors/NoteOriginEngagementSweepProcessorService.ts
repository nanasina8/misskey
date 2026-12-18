/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';

/**
 * 他のサーバーの投稿の反応を、発信元から裏で定期的に取る
 * （投稿から 1 時間・6 時間・24 時間の数、誰が反応したかの一覧、一覧に出てきた人の登録）。
 */
@Injectable()
export class NoteOriginEngagementSweepProcessorService {
	constructor(
		private noteOriginEngagementService: NoteOriginEngagementService,
	) {
	}

	@bindThis
	public async process(): Promise<void> {
		// 終わるのを待たない。20 分ほどかかることがあり、待つと、同じ順番待ちに並ぶほかの定期ジョブを止めてしまう
		this.noteOriginEngagementService.startSweep();
	}
}
