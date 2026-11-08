import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stellar addresses are 56 characters (Solana's are up to 44), and a Stellar participant's escrow
 * reference is "<challenge id>:<address>". Widening is safe for existing rows.
 */
export class StellarAddresses1794600000000 implements MigrationInterface {
  name = 'StellarAddresses1794600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const q = (sql: string) => queryRunner.query(sql);
    await q(`ALTER TABLE "wallets" ALTER COLUMN "address" TYPE character varying(64)`);
    await q(`ALTER TABLE "wallets" ALTER COLUMN "funded_by" TYPE character varying(64)`);
    await q(`ALTER TABLE "challenges" ALTER COLUMN "challenge_pda" TYPE character varying(64)`);
    await q(`ALTER TABLE "challenges" ALTER COLUMN "vault_pda" TYPE character varying(64)`);
    await q(`ALTER TABLE "participants" ALTER COLUMN "wallet" TYPE character varying(64)`);
    await q(`ALTER TABLE "participants" ALTER COLUMN "participant_pda" TYPE character varying(100)`);
    await q(`ALTER TABLE "sponsor_contributions" ALTER COLUMN "wallet" TYPE character varying(64)`);
  }

  public async down(): Promise<void> {
    // Narrowing back could cut Stellar addresses; leave the wider columns.
  }
}
