import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Addresses refused at the door: scanners probing for secrets, or blocked by an admin. */
export class BlockedIps1794200000000 implements MigrationInterface {
  name = 'BlockedIps1794200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "blocked_ips" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "ip" character varying(64) NOT NULL, "reason" character varying(300) NOT NULL, "source" character varying(10) NOT NULL DEFAULT 'auto', "expires_at" TIMESTAMP WITH TIME ZONE, "hits" integer NOT NULL DEFAULT 0, "created_by_id" uuid, CONSTRAINT "PK_blocked_ips" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_blocked_ips_ip" ON "blocked_ips" ("ip")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "blocked_ips"`);
  }
}
