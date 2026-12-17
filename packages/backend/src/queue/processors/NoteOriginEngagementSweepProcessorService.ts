/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Injectable } from '@nestjs/common';
import { bindThis } from '@/decorators.js';
import { NoteOriginEngagementService } from '@/core/NoteOriginEngagementService.js';

/**
 * 他のサーバーの投稿の反応の数を、発信元から裏で定期的に取る（投稿から 1 時間・6 時間・24 時間）。
 */
@Injectable()
export class NoteOriginEngagementSweepProcessorService {
	constructor(
		private noteOriginEngagementService: NoteOriginEngagementService,
	) {
	}

	@bindThis
	public async process(): Promise<void> {
		await this.noteOriginEngagementService.sweep();
	}
}
