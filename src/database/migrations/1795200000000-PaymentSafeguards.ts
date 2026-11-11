import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Payment safeguards: a withdrawal fee recorded on each withdrawal, and a queue of money that arrived
 * but couldn't be credited automatically (refund cases), replacing log lines nobody saw.
 */
export class PaymentSafeguards1795200000000 implements MigrationInterface {
  name = 'PaymentSafeguards1795200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "withdrawals" ADD COLUMN IF NOT EXISTS "fee" numeric(20,0) NOT NULL DEFAULT 0`);
    await queryRunner.query(
      `CREATE TABLE "refund_cases" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "provider" character varying(8) NOT NULL, "external_id" character varying(140) NOT NULL, "user_id" uuid, "amount" character varying(40) NOT NULL, "asset" character varying(16) NOT NULL, "sender" character varying(160), "memo" character varying(64), "reason" character varying(300) NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'open', "resolution" character varying(10), "note" character varying(300), "reference" character varying(140), "resolved_by_id" uuid, "resolved_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_refund_cases" PRIMARY KEY ("id"), CONSTRAINT "UQ_refund_cases_provider_external" UNIQUE ("provider", "external_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_refund_cases_user" ON "refund_cases" ("user_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_refund_cases_status" ON "refund_cases" ("status")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "refund_cases"`);
    await queryRunner.query(`ALTER TABLE "withdrawals" DROP COLUMN IF EXISTS "fee"`);
  }
}
