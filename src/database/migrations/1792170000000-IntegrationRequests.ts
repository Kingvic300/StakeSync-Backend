import type { MigrationInterface, QueryRunner } from 'typeorm';

export class IntegrationRequests1792170000000 implements MigrationInterface {
  name = 'IntegrationRequests1792170000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "integration_requests" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "key" character varying(40) NOT NULL, "name" character varying(40) NOT NULL, "note" character varying(300) NOT NULL DEFAULT '', CONSTRAINT "UQ_0cbe01776c25e583ad6c2e68b0f" UNIQUE ("user_id", "key"), CONSTRAINT "PK_f47eadf5a3768638acb7ddb2f4f" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_158766036675365bb4aa04c785" ON "integration_requests" ("key") `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_158766036675365bb4aa04c785"`);
    await queryRunner.query(`DROP TABLE "integration_requests"`);
  }
}
