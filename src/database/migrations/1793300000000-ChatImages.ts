import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Chat messages can carry one photo. */
export class ChatImages1793300000000 implements MigrationInterface {
  name = 'ChatImages1793300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "messages" ADD "image" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "image"`);
  }
}
