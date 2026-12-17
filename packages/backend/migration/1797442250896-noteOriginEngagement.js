/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

// リモート投稿の反応（数・リアクション・リノート）を、発信元サーバーから持ってくるための表と列。
// 連合で届いたもの（note_reaction / note）とは別に持ち、どの経路で取ったか（route）を残す。
// note."originCounts" は表示用の数（連合で届いた数と大きい方を見せる）、meta の一覧は信用しないサーバー。
// sweepStage は裏の定期取得の進み具合、rankingCredit は人気の点数に足した数。
export class NoteOriginEngagement1797442250896 {
	name = 'NoteOriginEngagement1797442250896';

	async up(queryRunner) {
		await queryRunner.query(`CREATE TABLE "note_origin_engagement" ("noteId" character varying(32) NOT NULL, "route" character varying(32), "status" character varying(32) NOT NULL, "statusDetail" character varying(512), "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "reactionCount" integer, "renoteCount" integer, "reactions" jsonb NOT NULL DEFAULT '{}', "reactionEmojis" jsonb NOT NULL DEFAULT '{}', "listStatus" character varying(16) NOT NULL DEFAULT 'none', "listSyncedAt" TIMESTAMP WITH TIME ZONE, "reactionListComplete" boolean NOT NULL DEFAULT false, "renoteListComplete" boolean NOT NULL DEFAULT false, "unresolvedUserCount" integer NOT NULL DEFAULT '0', "sweepStage" smallint NOT NULL DEFAULT '0', "rankingCredit" integer NOT NULL DEFAULT '0', CONSTRAINT "PK_4b08edf80f9761317dcc3e222f7" PRIMARY KEY ("noteId"))`);
		await queryRunner.query(`CREATE TABLE "note_origin_reaction" ("id" character varying(32) NOT NULL, "noteId" character varying(32) NOT NULL, "userId" character varying(32), "username" character varying(128) NOT NULL, "host" character varying(128) NOT NULL, "remoteKey" character varying(300) NOT NULL, "remoteId" character varying(128), "reaction" character varying(260) NOT NULL, "route" character varying(32) NOT NULL, "reactedAt" TIMESTAMP WITH TIME ZONE, "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_1550d4d35f1be543b8fd453bbb2" PRIMARY KEY ("id"))`);
		await queryRunner.query(`CREATE INDEX "IDX_note_origin_reaction_userId" ON "note_origin_reaction" ("userId")`);
		await queryRunner.query(`CREATE UNIQUE INDEX "IDX_note_origin_reaction_noteId_remoteKey" ON "note_origin_reaction" ("noteId", "remoteKey")`);
		await queryRunner.query(`CREATE TABLE "note_origin_renote" ("id" character varying(32) NOT NULL, "noteId" character varying(32) NOT NULL, "userId" character varying(32), "username" character varying(128) NOT NULL, "host" character varying(128) NOT NULL, "remoteKey" character varying(600) NOT NULL, "remoteUri" character varying(512), "isQuote" boolean NOT NULL DEFAULT false, "route" character varying(32) NOT NULL, "renotedAt" TIMESTAMP WITH TIME ZONE, "fetchedAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_41992be19174d1ad66760d4ad4c" PRIMARY KEY ("id"))`);
		await queryRunner.query(`CREATE INDEX "IDX_note_origin_renote_userId" ON "note_origin_renote" ("userId")`);
		await queryRunner.query(`CREATE UNIQUE INDEX "IDX_note_origin_renote_noteId_remoteKey" ON "note_origin_renote" ("noteId", "remoteKey")`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" ADD CONSTRAINT "FK_note_origin_engagement_note" FOREIGN KEY ("noteId") REFERENCES "note"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" ADD CONSTRAINT "FK_note_origin_reaction_note" FOREIGN KEY ("noteId") REFERENCES "note"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" ADD CONSTRAINT "FK_note_origin_reaction_user" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" ADD CONSTRAINT "FK_note_origin_renote_note" FOREIGN KEY ("noteId") REFERENCES "note"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" ADD CONSTRAINT "FK_note_origin_renote_user" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE NO ACTION`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "enableNoteOriginEngagement" boolean NOT NULL DEFAULT true`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "noteOriginEngagementIgnoredHosts" character varying(1024) array NOT NULL DEFAULT '{}'`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "enableNoteOriginEngagementSweep" boolean NOT NULL DEFAULT true`);
		await queryRunner.query(`ALTER TABLE "meta" ADD "noteOriginEngagementRankingWeight" real NOT NULL DEFAULT '0.5'`);
		await queryRunner.query(`ALTER TABLE "note" ADD "originCounts" jsonb`);
		await queryRunner.query(`COMMENT ON COLUMN "note"."originCounts" IS 'Reaction and renote counts fetched from the origin server of a remote note.'`);
	}

	async down(queryRunner) {
		await queryRunner.query(`ALTER TABLE "note" DROP COLUMN "originCounts"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "noteOriginEngagementRankingWeight"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "enableNoteOriginEngagementSweep"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "noteOriginEngagementIgnoredHosts"`);
		await queryRunner.query(`ALTER TABLE "meta" DROP COLUMN "enableNoteOriginEngagement"`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" DROP CONSTRAINT "FK_note_origin_renote_user"`);
		await queryRunner.query(`ALTER TABLE "note_origin_renote" DROP CONSTRAINT "FK_note_origin_renote_note"`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" DROP CONSTRAINT "FK_note_origin_reaction_user"`);
		await queryRunner.query(`ALTER TABLE "note_origin_reaction" DROP CONSTRAINT "FK_note_origin_reaction_note"`);
		await queryRunner.query(`ALTER TABLE "note_origin_engagement" DROP CONSTRAINT "FK_note_origin_engagement_note"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_renote_noteId_remoteKey"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_renote_userId"`);
		await queryRunner.query(`DROP TABLE "note_origin_renote"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_reaction_noteId_remoteKey"`);
		await queryRunner.query(`DROP INDEX "public"."IDX_note_origin_reaction_userId"`);
		await queryRunner.query(`DROP TABLE "note_origin_reaction"`);
		await queryRunner.query(`DROP TABLE "note_origin_engagement"`);
	}
}
