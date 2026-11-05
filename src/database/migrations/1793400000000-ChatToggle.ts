import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Hosts can switch a challenge's group chat off. Existing challenges keep it on. */
export class ChatToggle1793400000000 implements MigrationInterface {
  name = 'ChatToggle1793400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "challenges" ADD "chat_enabled" boolean NOT NULL DEFAULT true`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "challenges" DROP COLUMN "chat_enabled"`);
  }
}
