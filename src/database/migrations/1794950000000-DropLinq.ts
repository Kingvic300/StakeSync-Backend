import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Linq naira deposits were removed. Drops what LinqNaira1794900000000 created, if it ever ran. */
export class DropLinq1794950000000 implements MigrationInterface {
  name = 'DropLinq1794950000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "linq_orders"`);
    await queryRunner.query(`ALTER TABLE "deposit_accounts" DROP COLUMN IF EXISTS "verified_at"`);
  }

  public async down(): Promise<void> {
    // Nothing to restore: the feature is gone.
  }
}
