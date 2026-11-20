import type { MigrationInterface, QueryRunner } from 'typeorm';

/** X, LinkedIn and Instagram handles on the profile, and when the "add your socials" prompt last showed. */
export class SocialHandles1795600000000 implements MigrationInterface {
  name = 'SocialHandles1795600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "x_handle" varchar(15)`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "linkedin_handle" varchar(100)`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "instagram_handle" varchar(30)`);
    await queryRunner.query(`ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "social_prompt_at" timestamptz`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "social_prompt_at"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "instagram_handle"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "linkedin_handle"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "x_handle"`);
  }
}
