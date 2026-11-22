import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Final place on a finished challenge, so the finish pop-up can show it. */
export class NotificationRank1796000000000 implements MigrationInterface {
  name = 'NotificationRank1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "rank" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "notifications" DROP COLUMN IF EXISTS "rank"`);
  }
}
