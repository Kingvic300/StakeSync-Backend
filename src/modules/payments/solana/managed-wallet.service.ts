import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Keypair, PublicKey } from '@solana/web3.js';
import { Repository } from 'typeorm';
import { AppError } from '../../../common/errors.js';
import { Events, type WalletLinkedEvent } from '../../../common/events.js';
import { CryptoService } from '../../../core/crypto.service.js';
import { Wallet } from '../../users/entities/user.entities.js';
import { SolanaService } from './solana.service.js';

/** Rent for one participant account, plus headroom. */
const MIN_SOL_FOR_JOIN = 2_000_000;

/**
 * Wallets Stake-Sync holds for people who pay in local currency (onboarding answer "I don't use
 * crypto"). Keys are encrypted at rest. Before launch, move signing to a KMS/HSM or an embedded
 * wallet provider, and check the licensing this custody needs where you operate.
 */
@Injectable()
export class ManagedWalletService {
  private readonly log = new Logger('ManagedWallets');
  private readonly drip: number;

  constructor(
    @InjectRepository(Wallet) private readonly wallets: Repository<Wallet>,
    private readonly crypto: CryptoService,
    private readonly solana: SolanaService,
    private readonly events: EventEmitter2,
    config: ConfigService,
  ) {
    this.drip = config.get<number>('solana.rentDripLamports') ?? 3_000_000;
  }

  find(userId: string) {
    return this.wallets.findOneBy({ userId, kind: 'managed' });
  }

  async getOrCreate(userId: string) {
    const existing = await this.find(userId);
    if (existing) return existing;
    const kp = Keypair.generate();
    const hasPrimary = await this.wallets.existsBy({ userId, primary: true });
    const wallet = await this.wallets.save(
      this.wallets.create({
        userId,
        address: kp.publicKey.toBase58(),
        kind: 'managed',
        secretKey: this.crypto.seal(Buffer.from(kp.secretKey)),
        primary: !hasPrimary,
        verifiedAt: new Date(),
      }),
    );
    this.events.emit(Events.WalletLinked, { userId, address: wallet.address, kind: 'managed' } satisfies WalletLinkedEvent);
    return wallet;
  }

  async keypair(userId: string) {
    const w = await this.find(userId);
    if (!w?.secretKey) throw new AppError('no_managed_wallet', 'Add money first to set up your Stake-Sync balance.');
    return Keypair.fromSecretKey(new Uint8Array(this.crypto.open(w.secretKey)));
  }

  /** Managed wallets need a little SOL for account rent when joining; the platform tops it up. */
  async ensureRent(address: string) {
    const balance = await this.solana.solBalance(new PublicKey(address));
    if (balance >= MIN_SOL_FOR_JOIN) return;
    this.log.log(`Topping up rent for ${address}`);
    await this.solana.dripSol(new PublicKey(address), this.drip);
  }
}
