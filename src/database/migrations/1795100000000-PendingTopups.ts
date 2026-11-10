import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Wallet top-ups from other chains the app reported but the chain hadn't confirmed yet; re-checked each minute. */
export class PendingTopups1795100000000 implements MigrationInterface {
  name = 'PendingTopups1795100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "pending_topups" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "chain" character varying(8) NOT NULL, "tx_id" character varying(100) NOT NULL, "attempts" integer NOT NULL DEFAULT 0, CONSTRAINT "PK_pending_topups" PRIMARY KEY ("id"), CONSTRAINT "UQ_pending_topups_chain_tx" UNIQUE ("chain", "tx_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_pending_topups_user" ON "pending_topups" ("user_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "pending_topups"`);
  }
}
