import type { MigrationInterface, QueryRunner } from 'typeorm';

export class OrgSponsorFee1792800000000 implements MigrationInterface {
  name = 'OrgSponsorFee1792800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" ADD "fee" numeric(20,0) NOT NULL DEFAULT '0'`);
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" ADD "fee_status" character varying(10) NOT NULL DEFAULT 'none'`);
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" ADD "fee_signature" character varying(100)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" DROP COLUMN "fee_signature"`);
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" DROP COLUMN "fee_status"`);
    await queryRunner.query(`ALTER TABLE "sponsor_contributions" DROP COLUMN "fee"`);
  }
}
