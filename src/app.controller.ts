import { Controller, Get } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { DataSource } from 'typeorm';
import { Public } from './common/auth.js';
import { EscrowChain } from './modules/payments/chain/escrow-chain.js';
import { klyroAutoEnabled } from './modules/credits/klyro-auto.js';

@Controller()
export class AppController {
  constructor(
    private readonly db: DataSource,
    private readonly chain: EscrowChain,
  ) {}

  /** Liveness and readiness for the load balancer and status page. */
  @Public()
  @Get('health')
  async health() {
    const db = await this.db
      .query('SELECT 1')
      .then(() => true)
      .catch(() => false);
    // Exactly one deployed copy must run the jobs; a quick way to see this one does.
    const jobs = process.env.SCHEDULED_JOBS !== 'false' && process.env.CHAIN_WORKERS !== 'false';
    return { ok: db, db, cluster: this.chain.network, chain: this.chain.kind, payments: this.chain.ready, jobs, autoPayout: { enabled: klyroAutoEnabled(), wallet: payoutWallet() } };
  }
}

/** The payout wallet's public address, or null when its secret is missing or invalid. Never the secret. */
function payoutWallet(): string | null {
  try {
    const secret = process.env.STELLAR_AUTO_SIGNER_SECRET?.trim();
    return secret ? Keypair.fromSecret(secret).publicKey() : null;
  } catch {
    return null;
  }
}
