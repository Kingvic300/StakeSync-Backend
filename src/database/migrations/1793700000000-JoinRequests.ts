import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Requests to join private challenges and organizations. */
export class JoinRequests1793700000000 implements MigrationInterface {
  name = 'JoinRequests1793700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "join_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "target_kind" character varying(10) NOT NULL, "target_id" uuid NOT NULL, "user_id" uuid NOT NULL, "status" character varying(10) NOT NULL DEFAULT 'pending', "message" character varying(280), "decided_by_id" uuid, "decided_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_join_requests" PRIMARY KEY ("id"), CONSTRAINT "UQ_join_requests_target_user" UNIQUE ("target_kind", "target_id", "user_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_join_requests_target_status" ON "join_requests" ("target_kind", "target_id", "status")`);
    await queryRunner.query(`CREATE INDEX "IDX_join_requests_user" ON "join_requests" ("user_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "join_requests"`);
  }
}
