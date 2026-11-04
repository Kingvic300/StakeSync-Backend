import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Members can ask for more credits, and can leave a challenge early (forfeiting their stake). */
export class CreditRequestsAndLeaving1793200000000 implements MigrationInterface {
  name = 'CreditRequestsAndLeaving1793200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "credit_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "amount" numeric(20,0) NOT NULL, "reason" character varying(280) NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'pending', "granted" numeric(20,0), "decided_by_id" uuid, "decision_note" character varying(280), "decided_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_credit_requests" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_credit_requests_user" ON "credit_requests" ("user_id") `);
    await queryRunner.query(`CREATE INDEX "IDX_credit_requests_status" ON "credit_requests" ("status") `);
    // One open request per person, enforced by the database so two taps can't make two.
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_credit_requests_one_pending" ON "credit_requests" ("user_id") WHERE "status" = 'pending'`);
    await queryRunner.query(`ALTER TABLE "participants" ADD "left_at" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "participants" DROP COLUMN "left_at"`);
    await queryRunner.query(`DROP TABLE "credit_requests"`);
  }
}
