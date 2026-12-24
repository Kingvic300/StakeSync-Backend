import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Goals can now be up to 2,000 characters. */
export class PactGoalLength1796700000000 implements MigrationInterface {
  name = 'PactGoalLength1796700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "pacts" ALTER COLUMN "goal" TYPE varchar(2000)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "pacts" ALTER COLUMN "goal" TYPE varchar(200)`);
  }
}
