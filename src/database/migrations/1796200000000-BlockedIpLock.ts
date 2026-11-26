import type { MigrationInterface, QueryRunner } from 'typeorm';

/** A blocked address can be locked: blocked for good, and no admin can unblock it until a super admin unlocks it. */
export class BlockedIpLock1796200000000 implements MigrationInterface {
  name = 'BlockedIpLock1796200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "blocked_ips" ADD COLUMN IF NOT EXISTS "locked" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "blocked_ips" ADD COLUMN IF NOT EXISTS "locked_by_id" uuid`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "blocked_ips" DROP COLUMN IF EXISTS "locked_by_id"`);
    await queryRunner.query(`ALTER TABLE "blocked_ips" DROP COLUMN IF EXISTS "locked"`);
  }
}
