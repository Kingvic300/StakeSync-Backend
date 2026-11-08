import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Paystack per-member account numbers (deposits) and Paystack Transfers (withdrawals). */
export class PaystackAccountsAndTransfers1794500000000 implements MigrationInterface {
  name = 'PaystackAccountsAndTransfers1794500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE "deposit_accounts" ADD "external_ref" character varying(60)`);
    await q(`CREATE UNIQUE INDEX "UQ_deposit_accounts_external_ref" ON "deposit_accounts" ("provider", "external_ref") WHERE "external_ref" IS NOT NULL`);
    await q(`ALTER TABLE "payout_accounts" ADD "recipient_code" character varying(60)`);
    await q(`ALTER TABLE "withdrawals" ADD "transfer_attempts" smallint NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE "withdrawals" DROP COLUMN "transfer_attempts"`);
    await q(`ALTER TABLE "payout_accounts" DROP COLUMN "recipient_code"`);
    await q(`DROP INDEX "UQ_deposit_accounts_external_ref"`);
    await q(`ALTER TABLE "deposit_accounts" DROP COLUMN "external_ref"`);
  }
}
