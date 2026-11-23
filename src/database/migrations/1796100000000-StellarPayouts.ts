import type { MigrationInterface, QueryRunner } from 'typeorm';

/** USDC payouts from the treasury multisig to outside wallets: prepared, signed outside the app, then submitted. */
export class StellarPayouts1796100000000 implements MigrationInterface {
  name = 'StellarPayouts1796100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "stellar_payouts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "status" varchar(16) NOT NULL, "to_address" varchar(56) NOT NULL, "amount" numeric(20,7) NOT NULL, "note" varchar(200) NOT NULL, "tx_hash" varchar(64) NOT NULL, "stellar_hash" varchar(64), "prepared_by_id" uuid NOT NULL, "paid_by_id" uuid, "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, "paid_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_stellar_payouts_id" PRIMARY KEY ("id"))`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_stellar_payouts_status" ON "stellar_payouts" ("status")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "stellar_payouts"`);
  }
}
