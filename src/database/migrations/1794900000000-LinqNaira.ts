import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Buying credits with naira through Linq: Linq orders, and when a member's NIN was verified. */
export class LinqNaira1794900000000 implements MigrationInterface {
  name = 'LinqNaira1794900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE "deposit_accounts" ADD COLUMN IF NOT EXISTS "verified_at" TIMESTAMP WITH TIME ZONE`);
    await q(
      `CREATE TABLE "linq_orders" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "order_id" character varying(100) NOT NULL, "customer_ref" character varying(60) NOT NULL, "amount_usdc" numeric(20,0) NOT NULL, "amount_ngn" numeric(16,2) NOT NULL, "rate" numeric(14,2) NOT NULL, "fee" numeric(16,2) NOT NULL DEFAULT 0, "account_number" character varying(20) NOT NULL, "bank_name" character varying(80) NOT NULL, "account_name" character varying(120) NOT NULL, "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, "state" character varying(10) NOT NULL DEFAULT 'open', "provider_status" character varying(60), "tx_hash" character varying(64), "credited_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_linq_orders" PRIMARY KEY ("id"), CONSTRAINT "CHK_linq_orders_positive" CHECK ("amount_usdc" > 0))`,
    );
    await q(`CREATE INDEX "IDX_linq_orders_user" ON "linq_orders" ("user_id")`);
    await q(`CREATE UNIQUE INDEX "IDX_linq_orders_order_id" ON "linq_orders" ("order_id")`);
    await q(`CREATE INDEX "IDX_linq_orders_state" ON "linq_orders" ("state")`);
    // One Stellar payment pays one order.
    await q(`CREATE UNIQUE INDEX "IDX_linq_orders_tx_hash" ON "linq_orders" ("tx_hash") WHERE "tx_hash" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "linq_orders"`);
    await queryRunner.query(`ALTER TABLE "deposit_accounts" DROP COLUMN IF EXISTS "verified_at"`);
  }
}
