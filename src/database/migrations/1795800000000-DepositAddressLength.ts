import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Veil wallets are Stellar contract addresses (56 characters), which didn't fit the 44-character column. */
export class DepositAddressLength1795800000000 implements MigrationInterface {
  name = 'DepositAddressLength1795800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "deposit_accounts" ALTER COLUMN "address" TYPE varchar(64)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "deposit_accounts" ALTER COLUMN "address" TYPE varchar(44)`);
  }
}
