import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Public } from './common/auth.js';
import { EscrowChain } from './modules/payments/chain/escrow-chain.js';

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
    return { ok: db, db, cluster: this.chain.network, chain: this.chain.kind, payments: this.chain.ready, jobs };
  }
}
