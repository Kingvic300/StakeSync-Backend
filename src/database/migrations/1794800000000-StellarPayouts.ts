import type { MigrationInterface, QueryRunner } from 'typeorm';

/** USDC withdrawals go to Stellar addresses (56 characters), with an optional memo for exchanges. */
export class StellarPayouts1794800000000 implements MigrationInterface {
  name = 'StellarPayouts1794800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payout_accounts" ALTER COLUMN "address" TYPE character varying(64)`);
    await queryRunner.query(`ALTER TABLE "payout_accounts" ADD COLUMN IF NOT EXISTS "memo" character varying(28)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "payout_accounts" DROP COLUMN IF EXISTS "memo"`);
  }
}
