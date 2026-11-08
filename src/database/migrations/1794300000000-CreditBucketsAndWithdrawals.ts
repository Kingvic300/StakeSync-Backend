import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Off-chain money (2026-11-07):
 * - `credit_entries.bucket`: 'bought' or 'welcome'. Existing purchases become 'bought'; everything
 *   else was play money and stays 'welcome'. credit_entries is append-only, so its trigger is
 *   paused for this one backfill and switched straight back on.
 * - `challenges.credit_pool`: which bucket a credit challenge takes. Existing ones are 'welcome'.
 * - `payout_accounts` and `withdrawals`: cashing out bought credits to a bank or a USDC address.
 */
export class CreditBucketsAndWithdrawals1794300000000 implements MigrationInterface {
  name = 'CreditBucketsAndWithdrawals1794300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE "credit_entries" ADD "bucket" character varying(8) NOT NULL DEFAULT 'welcome'`);
    await q(`ALTER TABLE "credit_entries" DISABLE TRIGGER "TRG_credit_entries_append_only"`);
    await q(`UPDATE "credit_entries" SET "bucket" = 'bought' WHERE "kind" = 'purchase'`);
    await q(`ALTER TABLE "credit_entries" ENABLE TRIGGER "TRG_credit_entries_append_only"`);
    await q(`ALTER TABLE "credit_entries" ADD CONSTRAINT "CHK_credit_entries_bucket" CHECK ("bucket" IN ('bought', 'welcome'))`);
    await q(`CREATE INDEX "IDX_credit_entries_user_bucket" ON "credit_entries" ("user_id", "bucket")`);

    await q(`ALTER TABLE "challenges" ADD "credit_pool" character varying(8) NOT NULL DEFAULT 'welcome'`);

    await q(
      `CREATE TABLE "payout_accounts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "currency" character varying(4) NOT NULL, "bank_code" character varying(12), "bank_name" character varying(80), "account_number" character varying(10), "account_name" character varying(120), "name_verified" boolean NOT NULL DEFAULT false, "address" character varying(44), "removed_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_payout_accounts" PRIMARY KEY ("id"))`,
    );
    await q(`CREATE INDEX "IDX_payout_accounts_user" ON "payout_accounts" ("user_id")`);

    await q(
      `CREATE TABLE "withdrawals" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "account_id" uuid NOT NULL, "currency" character varying(4) NOT NULL, "credits" numeric(20,0) NOT NULL, "rate" numeric(14,2) NOT NULL, "payout_minor" numeric(20,0) NOT NULL, "destination" jsonb NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'requested', "approvals" jsonb NOT NULL DEFAULT '[]', "approvals_needed" smallint NOT NULL DEFAULT 1, "decided_by_id" uuid, "note" character varying(300), "payout_ref" character varying(100), "paid_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_withdrawals" PRIMARY KEY ("id"), CONSTRAINT "CHK_withdrawals_positive" CHECK ("credits" > 0 AND "payout_minor" > 0))`,
    );
    await q(`CREATE INDEX "IDX_withdrawals_user" ON "withdrawals" ("user_id")`);
    await q(`CREATE INDEX "IDX_withdrawals_status" ON "withdrawals" ("status")`);
    await q(`CREATE UNIQUE INDEX "UQ_withdrawals_payout_ref" ON "withdrawals" ("currency", "payout_ref") WHERE "payout_ref" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`DROP TABLE "withdrawals"`);
    await q(`DROP TABLE "payout_accounts"`);
    await q(`ALTER TABLE "challenges" DROP COLUMN "credit_pool"`);
    await q(`DROP INDEX "IDX_credit_entries_user_bucket"`);
    await q(`ALTER TABLE "credit_entries" DROP CONSTRAINT "CHK_credit_entries_bucket"`);
    await q(`ALTER TABLE "credit_entries" DROP COLUMN "bucket"`);
  }
}
