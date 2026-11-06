import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Counts sign-in lockouts in a row, so repeated password guessing suspends the account. */
export class LoginLockouts1794000000000 implements MigrationInterface {
  name = 'LoginLockouts1794000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD "lockouts" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "lockouts"`);
  }
}
