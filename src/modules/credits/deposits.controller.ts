import { Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.js';
import { AppError } from '../../common/errors.js';
import { DepositsService } from './deposits.service.js';
import { paystackEnabled, PaystackService } from './paystack.service.js';
import { RubiesService, rubiesEnabled, type RubiesCallback } from './rubies.service.js';
import { NIGERIAN_BANKS } from './banks.js';

/** Buying credits by bank transfer or USDC, and the provider callbacks that report arrivals. */
@Controller('credits')
export class DepositsController {
  constructor(
    private readonly deposits: DepositsService,
    private readonly rubies: RubiesService,
    private readonly paystack: PaystackService,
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
