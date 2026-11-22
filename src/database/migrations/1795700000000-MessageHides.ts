import type { MigrationInterface, QueryRunner } from 'typeorm';

/** "Delete for me": one row per person per message hidden from their own chat view. */
export class MessageHides1795700000000 implements MigrationInterface {
  name = 'MessageHides1795700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "message_hides" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "message_id" uuid NOT NULL, "user_id" uuid NOT NULL, CONSTRAINT "PK_message_hides_id" PRIMARY KEY ("id"), CONSTRAINT "UQ_message_hides_message_user" UNIQUE ("message_id", "user_id"))`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_message_hides_message_id" ON "message_hides" ("message_id")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_message_hides_user_id" ON "message_hides" ("user_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "message_hides"`);
  }
}
