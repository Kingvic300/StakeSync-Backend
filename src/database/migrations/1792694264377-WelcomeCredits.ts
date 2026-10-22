import type { MigrationInterface, QueryRunner } from 'typeorm';

export class WelcomeCredits1792694264377 implements MigrationInterface {
  name = 'WelcomeCredits1792694264377';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "credit_entries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "challenge_id" uuid, "kind" character varying(12) NOT NULL, "amount" numeric(20,0) NOT NULL, "ref" character varying(160) NOT NULL, CONSTRAINT "PK_a1974466f4738c102e78f457632" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_a41bd76e384a1a2b3eef677096" ON "credit_entries" ("user_id") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_f8e617641cd60ccf5efcbb49c6" ON "credit_entries" ("ref") `);
    await queryRunner.query(`ALTER TABLE "challenges" ADD "currency" character varying(8) NOT NULL DEFAULT 'usd'`);
    // People who signed up before credits existed get the same $100 welcome credits.
    await queryRunner.query(
      `INSERT INTO "credit_entries" ("user_id", "kind", "amount", "ref") SELECT "id", 'welcome', 100000000, 'welcome:' || "id" FROM "users" ON CONFLICT DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "challenges" DROP COLUMN "currency"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_f8e617641cd60ccf5efcbb49c6"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_a41bd76e384a1a2b3eef677096"`);
    await queryRunner.query(`DROP TABLE "credit_entries"`);
  }
}
