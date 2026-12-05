import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Top-ups are Klyro now: rows recorded under the old 'veil' provider become 'klyro'. A person who already
 * has a Klyro wallet link keeps it, and their old link is dropped (one link per person and provider).
 */
export class VeilRowsToKlyro1796500000000 implements MigrationInterface {
  name = 'VeilRowsToKlyro1796500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "deposits" SET "provider" = 'klyro' WHERE "provider" = 'veil'`);
    await queryRunner.query(`UPDATE "credit_entries" SET "ref" = 'deposit:klyro:' || substr("ref", 14) WHERE "ref" LIKE 'deposit:veil:%'`);
    await queryRunner.query(`UPDATE "refund_cases" SET "provider" = 'klyro' WHERE "provider" = 'veil'`);
    await queryRunner.query(`DELETE FROM "deposit_accounts" v WHERE v."provider" = 'veil' AND EXISTS (SELECT 1 FROM "deposit_accounts" k WHERE k."user_id" = v."user_id" AND k."provider" = 'klyro')`);
    await queryRunner.query(`UPDATE "deposit_accounts" SET "provider" = 'klyro' WHERE "provider" = 'veil'`);
  }

  public async down(): Promise<void> {
    // Not reversible: old and new rows can't be told apart once merged.
  }
}
