import type { MigrationInterface, QueryRunner } from 'typeorm';

/** veil_intents is now klyro_intents: top-ups are paid with Klyro. Indexes keep their names. */
export class KlyroIntents1796400000000 implements MigrationInterface {
  name = 'KlyroIntents1796400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS "veil_intents" RENAME TO "klyro_intents"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS "klyro_intents" RENAME TO "veil_intents"`);
  }
}
