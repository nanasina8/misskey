/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// 発信元から取る「誰が反応したか」の一覧を、裏の定期取得でも取るための列。
// - note_origin_engagement: 一覧を取ったときの数、続きだけを取り足すための位置、リノートの一覧を取った時刻
// - note_origin_reaction / note_origin_renote: 後から人を登録するための actor の URI と、未登録の行を拾う索引
// - meta: 裏で一覧を取る投稿のしきい値、新しく登録する人数の上限、一覧を残す日数
export class NoteOriginEngagementLists1797550234512 {
	name = 'NoteOriginEngagementLists1797550234512';

	async up(queryRunner) {
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" ADD "listReactionCount" integer`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" ADD "reactionListCursor" character varying(128)`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" ADD "renoteListCursor" character varying(128)`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" ADD "renoteListSyncedAt" TIMESTAMP WITH TIME ZONE`);
		// これまでは、リアクションとリノートの一覧を同じときに取っていた。取り終えている投稿は、リノートの一覧も同じ時刻に取ったことにする
		await queryRunner.query(`UPDATE "note_origin_engagement" SET "renoteListSyncedAt" = "listSyncedAt" WHERE "listStatus" = 'done' AND "listSyncedAt" IS NOT NULL`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" ADD "actorUri" character varying(512)`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" ADD "actorUri" character varying(512)`);
		await queryRunner.query(`CREATE INDEX "IDX_note_origin_reaction_unresolved" ON "note_origin_reaction" ("noteId") WHERE "userId" IS NULL`);
		await queryRunner.query(`CREATE INDEX "IDX_note_origin_renote_unresolved" ON "note_origin_renote" ("noteId") WHERE "userId" IS NULL`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "noteOriginEngagementListThreshold" integer NOT NULL DEFAULT '10'`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "noteOriginEngagementDailyNewUsers" integer NOT NULL DEFAULT '1000'`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "noteOriginEngagementListRetentionDays" integer NOT NULL DEFAULT '30'`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "noteOriginEngagementListRetentionDays"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "noteOriginEngagementDailyNewUsers"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "noteOriginEngagementListThreshold"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_renote_unresolved"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_reaction_unresolved"`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" DROP COLUMN "actorUri"`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" DROP COLUMN "actorUri"`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" DROP COLUMN "renoteListSyncedAt"`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" DROP COLUMN "renoteListCursor"`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" DROP COLUMN "reactionListCursor"`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" DROP COLUMN "listReactionCount"`);
	}
}
