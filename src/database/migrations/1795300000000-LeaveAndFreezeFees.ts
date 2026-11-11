import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Early-leave and freeze fees, fixed on each challenge at creation (existing challenges keep 0, so
 * rules people already accepted don't change), and the leave fee locked on the participant who left.
 */
export class LeaveAndFreezeFees1795300000000 implements MigrationInterface {
  name = 'LeaveAndFreezeFees1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "challenges" ADD COLUMN IF NOT EXISTS "leave_fee_bps" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`ALTER TABLE "challenges" ADD COLUMN IF NOT EXISTS "freeze_fee_bps" integer NOT NULL DEFAULT 0`);
    await queryRunner.query(`ALTER TABLE "participants" ADD COLUMN IF NOT EXISTS "leave_fee" numeric(20,0) NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "participants" DROP COLUMN IF EXISTS "leave_fee"`);
    await queryRunner.query(`ALTER TABLE "challenges" DROP COLUMN IF EXISTS "freeze_fee_bps"`);
    await queryRunner.query(`ALTER TABLE "challenges" DROP COLUMN IF EXISTS "leave_fee_bps"`);
  }
}
