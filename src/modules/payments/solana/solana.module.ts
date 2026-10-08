import { Global, Module } from '@nestjs/common';
import { ManagedWalletService } from './managed-wallet.service.js';
import { SolanaService } from './solana.service.js';

@Global()
@Module({
  providers: [SolanaService, ManagedWalletService],
  exports: [SolanaService, ManagedWalletService],
})
export class SolanaModule {}
