import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Private messages between an organization's team and one member. */
export class OrgMessages1795000000000 implements MigrationInterface {
  name = 'OrgMessages1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "org_threads" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "org_id" uuid NOT NULL, "member_id" uuid NOT NULL, "last_message_at" TIMESTAMP WITH TIME ZONE NOT NULL, "last_preview" character varying(140) NOT NULL DEFAULT '', "last_from_team" boolean NOT NULL DEFAULT true, "member_read_at" TIMESTAMP WITH TIME ZONE, "team_read_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_org_threads" PRIMARY KEY ("id"), CONSTRAINT "UQ_org_threads_org_member" UNIQUE ("org_id", "member_id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_org_threads_org" ON "org_threads" ("org_id")`);
    await queryRunner.query(`CREATE INDEX "IDX_org_threads_member" ON "org_threads" ("member_id")`);
    await queryRunner.query(
      `CREATE TABLE "org_thread_messages" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "thread_id" uuid NOT NULL, "author_id" uuid NOT NULL, "from_team" boolean NOT NULL DEFAULT true, "body" character varying(2000) NOT NULL, CONSTRAINT "PK_org_thread_messages" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_org_thread_messages_thread_created" ON "org_thread_messages" ("thread_id", "created_at")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "org_thread_messages"`);
    await queryRunner.query(`DROP TABLE "org_threads"`);
  }
}
