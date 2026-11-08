import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { InjectRepository } from '@nestjs/typeorm';
import { IsString, MaxLength } from 'class-validator';
import { IsNull, Not, Repository } from 'typeorm';
import { CurrentUser, Public, type AuthUser } from '../../../common/auth.js';
import { AppError } from '../../../common/errors.js';
import { Wallet } from '../../users/entities/user.entities.js';
import { EscrowChain } from './escrow-chain.js';
import { StellarEscrow } from './stellar-escrow.js';

class SubmitDto {
  @IsString()
  @MaxLength(20_000)
  transaction: string;
}

@Controller('chain')
export class ChainController {
  constructor(
    private readonly chain: EscrowChain,
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
  ) {}

  /** Which chain this API runs on, so the app picks the right wallets. */
  @Public()
  @Get()
  info() {
    const stellar = this.chain instanceof StellarEscrow ? this.chain : null;
    return {
      chain: this.chain.kind,
      network: this.chain.network,
      contract: this.chain.contractId,
      ...(stellar ? { networkPassphrase: stellar.passphrase, rpcUrl: stellar.server.serverURL.toString(), usdc: stellar.usdc } : {}),
    };
  }

  /**
   * Stellar: the person's wallet signed a transaction we prepared; the platform adds the network fee
   * (a fee bump) and sends it. Returns the transaction id for the usual confirm call.
   */
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @HttpCode(200)
  @Post('submit')
  async submit(@CurrentUser() user: AuthUser, @Body() dto: SubmitDto) {
    if (!(this.chain instanceof StellarEscrow)) throw new AppError('wrong_chain', 'This API sends transactions from the wallet directly.');
    const mine = await this.wallets.find({ where: { userId: user.id, verifiedAt: Not(IsNull()) } });
    return this.chain.submitSigned(dto.transaction, mine.map((w) => w.address));
  }
}
