import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Buying credits with USDC on Stellar: each member gets a memo number from this sequence. */
export class StellarDeposits1794700000000 implements MigrationInterface {
  name = 'StellarDeposits1794700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Starts at six digits so a memo is never mistaken for a short test value.
    await queryRunner.query(`CREATE SEQUENCE IF NOT EXISTS "stellar_memo_seq" START 100001`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP SEQUENCE IF EXISTS "stellar_memo_seq"`);
  }
}
