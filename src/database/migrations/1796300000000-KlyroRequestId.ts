import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The Klyro payment request behind each top-up reference, so a payment can be confirmed with Klyro. */
export class KlyroRequestId1796300000000 implements MigrationInterface {
  name = 'KlyroRequestId1796300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "veil_intents" ADD COLUMN IF NOT EXISTS "request_id" varchar(64)`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_veil_intents_request_id" ON "veil_intents" ("request_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_veil_intents_request_id"`);
    await queryRunner.query(`ALTER TABLE "veil_intents" DROP COLUMN IF EXISTS "request_id"`);
  }
}
