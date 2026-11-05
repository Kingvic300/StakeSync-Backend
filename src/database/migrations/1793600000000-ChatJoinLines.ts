import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Chat lines like "Tolu joined", alongside ordinary messages. */
export class ChatJoinLines1793600000000 implements MigrationInterface {
  name = 'ChatJoinLines1793600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "messages" ADD "kind" character varying(10) NOT NULL DEFAULT 'text'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "messages" DROP COLUMN "kind"`);
  }
}
