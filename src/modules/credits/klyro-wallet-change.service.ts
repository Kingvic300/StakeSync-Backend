import { HttpStatus, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { StrKey } from '@stellar/stellar-sdk';
import { DataSource, In, IsNull } from 'typeorm';
import { AppError, unavailable } from '../../common/errors.js';
import { sha256Hex } from '../../common/crypto.js';
import { AuthToken } from '../auth/entities/auth.entities.js';
import { MailService } from '../notifications/mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { DepositAccount, PayoutAccount, Withdrawal } from '../payments/entities/payment.entities.js';
import { User } from '../users/entities/user.entities.js';
import { klyroAccount, klyroEnabled } from './klyro.js';

const CODE_TTL_MS = 15 * 60_000;
const IN_FLIGHT = ['requested', 'approved', 'sending'] as const;

/**
 * Changes the Klyro wallet linked to an account, which decides where withdrawals go. Two steps:
 * the person connects the new wallet in Klyro (the app sends its address here), then confirms with a
 * code emailed to them. Nothing changes while a withdrawal is in flight. After the change, the old
 * wallet's payout details are removed and the new wallet must be saved again, which starts the usual
 * payout cooldown, so a stolen session can't redirect money straight away.
 */
@Injectable()
export class KlyroWalletChangeService {
  constructor(
    private readonly data: DataSource,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
  ) {}

  async start(userId: string, addressInput: string) {
    if (!klyroEnabled()) throw unavailable('Klyro payments are not open yet.');
    const address = addressInput.trim();
    if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) {
      throw new AppError('invalid_wallet', 'That isn’t a Stellar wallet address.', HttpStatus.BAD_REQUEST);
    }
    const user = await this.data.getRepository(User).findOneByOrFail({ id: userId });
    if (!user.email || !user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email first, then change your Klyro wallet.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so payout details can’t be changed right now.', HttpStatus.FORBIDDEN);
    const linked = await this.data.getRepository(DepositAccount).findOneBy({ userId, provider: 'klyro' });
    if (!linked) throw new AppError('no_wallet', 'No Klyro wallet is linked yet. Tap Connect my Klyro wallet instead.', HttpStatus.CONFLICT);
    if (linked.address === address) throw new AppError('same_wallet', 'That Klyro wallet is already the one linked to your account.', HttpStatus.CONFLICT);
    await this.assertChangeable(userId, address);
    const acct = await klyroAccount(address).catch(() => {
      throw unavailable('Klyro couldn’t confirm that wallet right now. Try again in a moment.');
    });
    if (!acct.isKlyro) throw new AppError('not_klyro', 'That isn’t a Klyro wallet. Connect your Klyro wallet to change it.', HttpStatus.BAD_REQUEST);

    const tokens = this.data.getRepository(AuthToken);
    // One open request at a time: a new one replaces any earlier code.
    await tokens.update({ kind: 'klyro_relink', userId, usedAt: IsNull() }, { usedAt: new Date() });
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await tokens.save(tokens.create({ kind: 'klyro_relink', tokenHash: sha256Hex(`${userId}:${code}`), userId, data: { address, from: linked.address }, expiresAt: new Date(Date.now() + CODE_TTL_MS) }));
    await this.mail.send(
      user.email,
      `Your Stake-Sync code: ${code}`,
      `Use ${code} to change the Klyro wallet your withdrawals go to, to ${short(address)}. It works once, for 15 minutes.\n\nIf you didn't ask for this, don't share the code. Change your password now: someone may be signed in to your account.`,
    );
    return { sent: true, to: maskEmail(user.email), expiresInSeconds: CODE_TTL_MS / 1000 };
  }

  async confirm(userId: string, codeInput: string) {
    const code = codeInput.trim();
    const tokens = this.data.getRepository(AuthToken);
    const t = await tokens.findOneBy({ kind: 'klyro_relink', tokenHash: sha256Hex(`${userId}:${code}`), usedAt: IsNull() });
    if (!t || t.userId !== userId || t.expiresAt < new Date()) throw new AppError('invalid_code', 'That code didn’t work or has expired. Ask for a new one.', HttpStatus.UNAUTHORIZED);
    const used = await tokens.update({ id: t.id, usedAt: IsNull() }, { usedAt: new Date() });
    if (!used.affected) throw new AppError('invalid_code', 'That code was already used. Ask for a new one.', HttpStatus.UNAUTHORIZED);
    const address = typeof t.data.address === 'string' ? t.data.address : '';
    const from = typeof t.data.from === 'string' ? t.data.from : '';
    if (!address || !from) throw new AppError('invalid_code', 'That code didn’t work. Ask for a new one.', HttpStatus.UNAUTHORIZED);

    await this.data.transaction(async (m) => {
      await this.assertChangeable(userId, address, m.getRepository(DepositAccount), m.getRepository(Withdrawal));
      const res = await m.getRepository(DepositAccount).update({ userId, provider: 'klyro', address: from }, { address });
      if (!res.affected) throw new AppError('wallet_changed', 'Your linked Klyro wallet changed since you asked for the code. Start again.', HttpStatus.CONFLICT);
      // Withdrawals may only go to the linked wallet: the old one's payout details go with it.
      await m.getRepository(PayoutAccount).update({ userId, address: from, removedAt: IsNull() }, { removedAt: new Date() });
    });

    await this.notifications.notify(userId, {
      kind: 'activity',
      title: 'Klyro wallet changed',
      body: `Withdrawals now go to ${short(address)}. Save it as your payout wallet to use it. If this wasn’t you, change your password and contact support now.`,
      href: '/wallet',
      dedupeKey: `klyro-relink:${t.id}`,
    });
    return { address };
  }

  /** The new wallet is free and no withdrawal is moving money to the old one. */
  private async assertChangeable(userId: string, address: string, accounts = this.data.getRepository(DepositAccount), withdrawals = this.data.getRepository(Withdrawal)) {
    const owner = await accounts.findOneBy({ provider: 'klyro', address });
    if (owner && owner.userId !== userId) throw new AppError('wallet_taken', 'That wallet is linked to another account.', HttpStatus.CONFLICT);
    const busy = await withdrawals.countBy({ userId, status: In([...IN_FLIGHT]) });
    if (busy) throw new AppError('withdrawal_in_flight', 'A withdrawal is still on its way. Change your Klyro wallet once it has finished.', HttpStatus.CONFLICT);
  }
}

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const maskEmail = (e: string) => e.replace(/^(.)[^@]*(@.*)$/, (_, a: string, b: string) => `${a}•••${b}`);
