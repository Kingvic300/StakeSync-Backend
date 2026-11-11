import type { MigrationInterface, QueryRunner } from 'typeorm';

/** A reported message keeps a snapshot of its whole challenge chat, for moderators. */
export class ReportThreads1795400000000 implements MigrationInterface {
  name = 'ReportThreads1795400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" ADD COLUMN IF NOT EXISTS "context" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" DROP COLUMN IF EXISTS "context"`);
  }
}
