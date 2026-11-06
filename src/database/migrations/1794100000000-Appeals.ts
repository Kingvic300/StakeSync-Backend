import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Flagged members can appeal; a reviewer approves (reinstates) or denies with a note. */
export class Appeals1794100000000 implements MigrationInterface {
  name = 'Appeals1794100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "appeals" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "reason" character varying(500) NOT NULL, "message" text NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'pending', "decided_by_id" uuid, "decision" character varying(1000), "decided_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_appeals" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_appeals_user" ON "appeals" ("user_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_appeals_status" ON "appeals" ("status")`);
    // One pending appeal per member, enforced by the database too.
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_appeals_one_pending" ON "appeals" ("user_id") WHERE "status" = 'pending'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "appeals"`);
  }
}
