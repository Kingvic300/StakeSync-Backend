import type { MigrationInterface, QueryRunner } from 'typeorm';

/** One-time references for Veil payments: issued to a person for one amount, valid for a short time. */
export class VeilIntents1795900000000 implements MigrationInterface {
  name = 'VeilIntents1795900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "veil_intents" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "user_id" uuid NOT NULL, "reference" varchar(64) NOT NULL, "amount_units" numeric(20,0) NOT NULL, "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL, "used_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_veil_intents_id" PRIMARY KEY ("id"))`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_veil_intents_reference" ON "veil_intents" ("reference")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_veil_intents_user_id" ON "veil_intents" ("user_id")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "veil_intents"`);
  }
}
