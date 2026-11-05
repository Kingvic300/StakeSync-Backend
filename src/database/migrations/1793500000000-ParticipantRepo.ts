import type { MigrationInterface, QueryRunner } from 'typeorm';

/** GitHub challenges can have each member push to their own repository, named when they join. */
export class ParticipantRepo1793500000000 implements MigrationInterface {
  name = 'ParticipantRepo1793500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "participants" ADD "repo" character varying(201)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "participants" DROP COLUMN "repo"`);
  }
}
