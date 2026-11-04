import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Reading challenges (books, daily progress, AI-written quizzes) and profile colour themes. */
export class ReadingAndThemes1793000000000 implements MigrationInterface {
  name = 'ReadingAndThemes1793000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const base = `"id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()`;
    await queryRunner.query(
      `CREATE TABLE "reading_books" (${base}, "owner_id" uuid NOT NULL, "title" character varying(160) NOT NULL, "format" character varying(4) NOT NULL, "page_count" integer NOT NULL, "size_bytes" integer NOT NULL, "text_pages" integer NOT NULL DEFAULT '0', "pages" text array NOT NULL DEFAULT '{}', "data" bytea NOT NULL, CONSTRAINT "PK_cfec1220daee19f59269cd9dda1" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_c719573c85d5b3f67e88807fd0" ON "reading_books" ("owner_id") `);
    await queryRunner.query(
      `CREATE TABLE "reading_progress" (${base}, "participant_id" uuid NOT NULL, "challenge_id" uuid NOT NULL, "user_id" uuid NOT NULL, "period" integer NOT NULL, "active_secs" integer NOT NULL DEFAULT '0', "last_ping_at" TIMESTAMP WITH TIME ZONE, "last_check_at" TIMESTAMP WITH TIME ZONE, "check_asked_at" TIMESTAMP WITH TIME ZONE, "check_token" character varying(32), "checks_passed" integer NOT NULL DEFAULT '0', "checks_missed" integer NOT NULL DEFAULT '0', "pages_seen" integer array NOT NULL DEFAULT '{}', "quiz_attempts" integer NOT NULL DEFAULT '0', "best_score" integer, "passed_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "UQ_9e0f28f706b0b955d224e7d4021" UNIQUE ("participant_id", "period"), CONSTRAINT "PK_2360621825d1001b80d94996cbb" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_bb1377f2b14e9fc8e214ba98b9" ON "reading_progress" ("participant_id") `);
    await queryRunner.query(`CREATE INDEX "IDX_1ccfe0f5a6f1f633066f643a83" ON "reading_progress" ("challenge_id") `);
    await queryRunner.query(
      `CREATE TABLE "reading_quizzes" (${base}, "challenge_id" uuid NOT NULL, "period" integer NOT NULL, "questions" jsonb NOT NULL, CONSTRAINT "UQ_875f0d4954a8ede29d508f672fe" UNIQUE ("challenge_id", "period"), CONSTRAINT "PK_150abf0d35e1ab43f97921c5491" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_198464c675e8c38befb7904acc" ON "reading_quizzes" ("challenge_id") `);
    await queryRunner.query(`ALTER TABLE "users" ADD "profile_theme" character varying(12) NOT NULL DEFAULT 'ink'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "profile_theme"`);
    await queryRunner.query(`DROP TABLE "reading_quizzes"`);
    await queryRunner.query(`DROP TABLE "reading_progress"`);
    await queryRunner.query(`DROP TABLE "reading_books"`);
  }
}
