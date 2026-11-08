import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Buying credits by bank transfer (Rubies account numbers) and by sending USDC to a deposit address. */
export class Deposits1794400000000 implements MigrationInterface {
  name = 'Deposits1794400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(
      `CREATE TABLE "deposit_accounts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "provider" character varying(8) NOT NULL, "address" character varying(44) NOT NULL, "bank_name" character varying(80), "account_name" character varying(120), "token_account" character varying(44), "derivation_index" integer, "sweep_due_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_deposit_accounts" PRIMARY KEY ("id"), CONSTRAINT "UQ_deposit_accounts_user_provider" UNIQUE ("user_id", "provider"))`,
    );
    await q(`CREATE UNIQUE INDEX "IDX_deposit_accounts_address" ON "deposit_accounts" ("address")`);
    await q(`CREATE UNIQUE INDEX "UQ_deposit_accounts_token_account" ON "deposit_accounts" ("token_account") WHERE "token_account" IS NOT NULL`);
    await q(`CREATE UNIQUE INDEX "UQ_deposit_accounts_derivation" ON "deposit_accounts" ("derivation_index") WHERE "derivation_index" IS NOT NULL`);
    // Each USDC deposit address gets the next number; the address is derived from it.
    await q(`CREATE SEQUENCE IF NOT EXISTS "deposit_derivation_seq" START 1`);
    await q(
      `CREATE TABLE "deposits" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "provider" character varying(8) NOT NULL, "external_id" character varying(140) NOT NULL, "amount_minor" numeric(20,0) NOT NULL, "credits" numeric(20,0) NOT NULL, "rate" numeric(14,2) NOT NULL, "sender" character varying(160), CONSTRAINT "PK_deposits" PRIMARY KEY ("id"), CONSTRAINT "UQ_deposits_provider_external" UNIQUE ("provider", "external_id"), CONSTRAINT "CHK_deposits_positive" CHECK ("amount_minor" > 0 AND "credits" > 0))`,
    );
    await q(`CREATE INDEX "IDX_deposits_user" ON "deposits" ("user_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "deposits"`);
    await queryRunner.query(`DROP SEQUENCE IF EXISTS "deposit_derivation_seq"`);
    await queryRunner.query(`DROP TABLE "deposit_accounts"`);
  }
}
