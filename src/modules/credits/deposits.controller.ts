import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Req, type RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { IsIn, IsNumber, IsString, Length, Matches, Max, Min } from 'class-validator';
import { Admin, CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../../core/audit.service.js';
import { DepositsService } from './deposits.service.js';
import { KlyroWalletChangeService } from './klyro-wallet-change.service.js';
import { paystackEnabled, PaystackService } from './paystack.service.js';
import { RubiesService, rubiesEnabled, type RubiesCallback } from './rubies.service.js';
import { NIGERIAN_BANKS } from './banks.js';
import { TOPUP_CHAINS } from './wallet-topups.js';

class WalletLinkDto {
  @IsString()
  @Length(56, 56)
  address: string;
}

class WalletChangeCodeDto {
  @IsString()
  @Length(6, 6)
  code: string;
}

class StellarPayConfirmDto {
  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/)
  hash: string;

  @IsString()
  @Length(20, 64)
  reference: string;
}

class StellarPayIntentDto {
  @IsNumber()
  @Min(1)
  @Max(1000)
  amount: number;
}

class KlyroRecoverHashDto {
  /** The member's @handle or email. */
  @IsString()
  @Length(2, 254)
  member: string;

  @IsString()
  @Matches(/^[0-9a-fA-F]{64}$/)
  hash: string;
}

class WalletTopupDto {
  @IsIn(TOPUP_CHAINS.map((c) => c.id))
  chain: string;

  @IsString()
  @Length(60, 100)
  tx: string;
}

/** Buying credits by bank transfer or USDC, and the provider callbacks that report arrivals. */
@Controller('credits')
export class DepositsController {
  constructor(
    private readonly deposits: DepositsService,
    private readonly walletChange: KlyroWalletChangeService,
    private readonly rubies: RubiesService,
    private readonly paystack: PaystackService,
    private readonly audit: AuditService,
  ) {}

  private paystackBanks: { at: number; list: { code: string; name: string }[] } | null = null;

  @Get('deposit')
  overview(@CurrentUser() user: AuthUser) {
    return this.deposits.overview(user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Post('deposit/bank')
  bank(@CurrentUser() user: AuthUser) {
    return this.deposits.bankAccount(user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Post('deposit/usdc')
  usdc(@CurrentUser() user: AuthUser) {
    return this.deposits.usdcAddress(user.id);
  }

  /** USDC on Stellar: the treasury address and this person's memo. */
  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Post('deposit/stellar')
  stellar(@CurrentUser() user: AuthUser) {
    return this.deposits.stellarMemo(user.id);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('deposit/stellar/check')
  @HttpCode(200)
  checkStellar(@CurrentUser() user: AuthUser) {
    return this.deposits.checkStellar(user.id);
  }

  /** Paying from a wallet on another chain: the chains on, and this person's tag. */
  @Throttle({ default: { limit: 20, ttl: 3600_000 } })
  @Post('deposit/wallet')
  @HttpCode(200)
  wallet(@CurrentUser() user: AuthUser) {
    return this.deposits.walletTopup(user.id);
  }

  /** The app reports the transaction it sent, then asks again while it confirms. */
  @Throttle({ default: { limit: 60, ttl: 600_000 } })
  @Post('deposit/wallet/confirm')
  @HttpCode(200)
  confirmWallet(@CurrentUser() user: AuthUser, @Body() dto: WalletTopupDto) {
    return this.deposits.confirmWalletTopup(user.id, dto.chain, dto.tx);
  }

  /** Klyro Connect: whether Pay is on, and the app id, account and limits the app needs. */
  // Never cached: a stale "off" answer would hide Klyro after it's turned on.
  @Header('Cache-Control', 'no-store')
  @Get('deposit/klyro')
  klyroConfig() {
    return this.deposits.klyroConfig();
  }

  /** Links this person's Klyro wallet address, for withdrawals. */
  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post('deposit/klyro/wallet')
  @HttpCode(200)
  klyroWallet(@CurrentUser() user: AuthUser, @Body() dto: WalletLinkDto) {
    return this.deposits.linkKlyroWallet(user.id, dto.address);
  }

  /** Change the linked Klyro wallet, step 1: the new wallet's address (from Klyro connect). Emails a code. */
  @Throttle({ default: { limit: 5, ttl: 3600_000 } })
  @Post('deposit/klyro/wallet/change')
  @HttpCode(200)
  klyroWalletChange(@CurrentUser() user: AuthUser, @Body() dto: WalletLinkDto) {
    return this.walletChange.start(user.id, dto.address);
  }

  /** Change the linked Klyro wallet, step 2: the emailed code. */
  @Throttle({ default: { limit: 10, ttl: 3600_000 } })
  @Post('deposit/klyro/wallet/change/confirm')
  @HttpCode(200)
  klyroWalletChangeConfirm(@CurrentUser() user: AuthUser, @Body() dto: WalletChangeCodeDto) {
    return this.walletChange.confirm(user.id, dto.code);
  }

  /** A reference and a Klyro payment request for one payment, asked for once an amount is entered. Valid for 30 minutes. */
  @Throttle({ default: { limit: 30, ttl: 600_000 } })
  @Post('deposit/klyro/intent')
  @HttpCode(200)
  klyroIntent(@CurrentUser() user: AuthUser, @Body() dto: StellarPayIntentDto) {
    return this.deposits.createKlyroIntent(user.id, dto.amount);
  }

  /** The app reports the hash and reference of a Klyro payment. Asked again while Stellar confirms it. */
  @Throttle({ default: { limit: 60, ttl: 600_000 } })
  @Post('deposit/klyro/confirm')
  @HttpCode(200)
  confirmKlyro(@CurrentUser() user: AuthUser, @Body() dto: StellarPayConfirmDto) {
    return this.deposits.confirmKlyro(user.id, dto.hash, dto.reference);
  }

  /** Admin: credit a Klyro payment that went through but wasn't credited, from Klyro's record of the request. */
  @Admin('grant_credits')
  @Post('deposit/klyro/recover/:requestId')
  @HttpCode(200)
  recoverKlyro(@Param('requestId') requestId: string) {
    if (!/^[\w.:-]{1,64}$/.test(requestId)) throw new AppError('invalid_request', 'That isn’t a Klyro request id.');
    return this.deposits.recoverKlyro(requestId);
  }

  /** Admin: credit a Klyro payment by its Stellar hash, for a member named by handle or email (top-ups made before request ids were kept). */
  @Admin('grant_credits')
  @Post('deposit/klyro/recover-hash')
  @HttpCode(200)
  async recoverKlyroByHash(@CurrentUser() admin: AuthUser, @Body() dto: KlyroRecoverHashDto) {
    const r = await this.deposits.recoverKlyroByHash(dto.member, dto.hash);
    if (!r.already) await this.audit.log(admin.id, 'Recovered Klyro payment', dto.member, `Transaction ${dto.hash.toLowerCase()}`, { hash: dto.hash.toLowerCase(), credits: r.credits });
    return r;
  }

  /** Klyro's signed webhook (payment.confirmed). Set this URL in Klyro's console with KLYRO_WEBHOOK_SECRET. */
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('klyro/webhook')
  @HttpCode(200)
  klyroWebhook(@Req() req: RawBodyRequest<Request>, @Headers('x-klyro-signature') signature?: string) {
    return this.deposits.klyroWebhook(req.rawBody, signature);
  }

  /** "I've sent it": checks the chain now instead of waiting for the webhook. */
  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('deposit/usdc/check')
  @HttpCode(200)
  check(@CurrentUser() user: AuthUser) {
    return this.deposits.checkUsdc(user.id);
  }

  /** Banks a payout can go to: Paystack's list, else Rubies', else a short built-in list. */
  @Get('banks')
  async banks() {
    if (paystackEnabled()) {
      if (this.paystackBanks && Date.now() - this.paystackBanks.at < 86_400_000) return this.paystackBanks.list;
      const raw = await this.paystack.call<{ name: string; code: string; active?: boolean; is_deleted?: boolean }[]>('/bank?country=nigeria&currency=NGN&perPage=500').catch(() => []);
      const list = raw
        .filter((b) => b.active !== false && !b.is_deleted && b.code && b.name)
        .map((b) => ({ code: b.code, name: b.name }))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (list.length) {
        this.paystackBanks = { at: Date.now(), list };
        return list;
      }
    }
    if (rubiesEnabled()) {
      const list = await this.rubies.bankList().catch(() => []);
      if (list.length) return list;
    }
    return NIGERIAN_BANKS;
  }

  /** Rubies doesn't sign callbacks: the URL carries a secret, and every one is confirmed with Rubies. */
  @Public()
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Post('rubies/callback/:token')
  @HttpCode(200)
  rubiesCallback(@Param('token') token: string, @Body() body: RubiesCallback) {
    if (!this.rubies.validCallbackToken(token)) throw new AppError('unauthorized', 'Not allowed.', 401);
    return this.deposits.rubiesCallback(body ?? {});
  }

  @Public()
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @Post('helius/webhook')
  @HttpCode(200)
  helius(@Headers('authorization') auth: string | undefined, @Body() body: unknown) {
    if (!this.deposits.validHeliusAuth(auth)) throw new AppError('unauthorized', 'Not allowed.', 401);
    return this.deposits.heliusWebhook(body);
  }
}
