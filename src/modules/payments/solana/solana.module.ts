import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChainController } from '../chain/chain.controller.js';
import { EscrowChain } from '../chain/escrow-chain.js';
import { SolanaEscrow } from '../chain/solana-escrow.js';
import { StellarEscrow } from '../chain/stellar-escrow.js';
import { RentService } from './rent.service.js';
import { SolanaService } from './solana.service.js';

/** Solana plus the chain-neutral escrow, which is Solana or Stellar depending on CHAIN. */
@Global()
@Module({
  controllers: [ChainController],
  providers: [
    SolanaService,
    RentService,
    {
      provide: EscrowChain,
      inject: [ConfigService, SolanaService],
      useFactory: (config: ConfigService, solana: SolanaService) => (config.get('chain') === 'stellar' ? new StellarEscrow(config) : new SolanaEscrow(solana)),
    },
  ],
  exports: [SolanaService, RentService, EscrowChain],
})
export class SolanaModule {}
