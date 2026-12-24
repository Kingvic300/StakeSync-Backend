import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from '@solana/spl-token';
import { Keypair, PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DataSource, In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { AppError, notFound, unavailable } from '../../common/errors.js';
import { toUsd, USDC } from '../../common/money.js';
import { SettingsService } from '../../core/settings.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, Deposit, DepositAccount, PendingTopup, KlyroIntent, type DepositProvider } from '../payments/entities/payment.entities.js';
import { SolanaService } from '../payments/solana/solana.service.js';
import { USDC_DECIMALS } from '../payments/solana/stake-sync.constants.js';
import { User } from '../users/entities/user.entities.js';
import { arrivalPrice, buyRateProblem, FxService } from './fx.service.js';
import { PAYSTACK_ACCOUNT_CHARGE, paystackAccountsEnabled, PaystackService, upstreamStatus } from './paystack.service.js';
import { RefundCasesService } from './refund-cases.service.js';
import { nairaToKobo, RubiesService, rubiesEnabled, type RubiesCallback } from './rubies.service.js';
import { horizonUrl, memoKey, stellarAmountToUnits, stellarArrivals, stellarDepositAccount, stellarDepositsEnabled, stellarUncredited, stellarContractArrivals, type ContractArrival, type HorizonPayment } from './stellar-deposits.js';
import { checkEvmTopup, checkSolanaTopup, enabledTopupChains, topupChain, topupTreasury } from './wallet-topups.js';
import { checkKlyroPayment } from './klyro-check.js';
import { createKlyroPaymentRequest, findKlyroRequestByTx, klyroAccount, getKlyroPaymentRequest, klyroReceivedFits, verifyKlyroWebhook, klyroAppId, klyroConnectUrl, klyroEnabled, KLYRO_MAX_USDC } from './klyro.js';
import { randomToken } from '../../common/crypto.js';
import { StrKey } from '@stellar/stellar-sdk';

/** Settings key holding where the Stellar deposit scan left off: `{ account, token }` (Horizon paging token). */
const STELLAR_CURSOR = 'stellar_deposit_cursor';
/** Horizon's largest page, and how many pages one scan reads before leaving the rest for the next minute. */
const STELLAR_PAGE = 200;
const STELLAR_MAX_PAGES = 10;

/** USDC deposit addresses need DEPOSIT_SEED (64 hex characters) and USDC_DEPOSITS_ENABLED=true. */
export const usdcDepositsEnabled = () => /^[0-9a-f]{64}$/i.test(process.env.DEPOSIT_SEED ?? '') && process.env.USDC_DEPOSITS_ENABLED === 'true' && process.env.CHAIN !== 'stellar';

/**
 * The keypair behind deposit address number `index`. Derived, never stored: anyone with
 * DEPOSIT_SEED can move the money, so keep it as secret as the platform key.
 */
export function depositKeypair(seedHex: string, index: number) {
  const seed = createHmac('sha256', Buffer.from(seedHex, 'hex')).update(`stakesync-deposit:${index}`).digest();
  return Keypair.fromSeed(seed);
}

/**
 * How much USDC (base units) each of `owners` received in a parsed transaction, from the chain's
 * own before/after token balances. Outgoing moves (our sweeps) come out negative and are ignored.
 */
export function usdcReceived(tx: ParsedTransactionWithMeta, mint: string, owners: Set<string>) {
  const out = new Map<string, bigint>();
  if (!tx.meta || tx.meta.err) return out;
  const pre = new Map<number, bigint>();
  for (const b of tx.meta.preTokenBalances ?? []) if (b.mint === mint) pre.set(b.accountIndex, BigInt(b.uiTokenAmount.amount));
  for (const b of tx.meta.postTokenBalances ?? []) {
    if (b.mint !== mint || !b.owner || !owners.has(b.owner)) continue;
    const delta = BigInt(b.uiTokenAmount.amount) - (pre.get(b.accountIndex) ?? 0n);
    if (delta > 0n) out.set(b.owner, (out.get(b.owner) ?? 0n) + delta);
  }
  return out;
}

/**
 * Buying credits by sending money: a bank transfer to the member's own Rubies account number,
 * USDC to their own Solana deposit address, or USDC on Stellar to the treasury with their own memo. Each arrival becomes bought credits once
 * (`deposits` is unique per provider transaction, and the credit entry's ref is too).
 * Naira buys at the deposit price; USDC is 1:1.
 */
@Injectable()
export class DepositsService {
  private readonly log = new Logger('Deposits');

  constructor(
    @InjectRepository(DepositAccount) private readonly accounts: Repository<DepositAccount>,
    @InjectRepository(Deposit) private readonly deposits: Repository<Deposit>,
    @InjectRepository(PendingTopup) private readonly pendingTopups: Repository<PendingTopup>,
    @InjectRepository(KlyroIntent) private readonly klyroIntents: Repository<KlyroIntent>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly rubies: RubiesService,
    private readonly paystack: PaystackService,
    private readonly solana: SolanaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly data: DataSource,
    private readonly fx: FxService,
    private readonly cases: RefundCasesService,
  ) {}

  /** Naira buying is open: a buy price is set and it isn't behind the market. Alerts admins when it is. */
  private async nairaBuyOpen(price: number | null) {
    if (!price) return false;
    const market = await this.fx.market();
    const problem = buyRateProblem(price, market);
    if (problem) this.fx.alert('buy', problem, price, market);
    return !problem;
  }

  /** Naira per credit for a bank transfer that already arrived: the buy price, or the market floor if that's higher. */
  private async arrivalNgnPrice(price: number) {
    const market = (await this.fx.market()) ?? (await this.fx.last())?.rate ?? null;
    return arrivalPrice(price, market);
  }

  /** Naira per credit when buying. Set in admin settings, else CREDIT_PRICE (when Paystack charges NGN). */
  async ngnBuyPrice() {
    const rates = await this.settings.rates();
    if (rates.ngnPerCreditBuy) return rates.ngnPerCreditBuy;
    const env = (process.env.PAYSTACK_CURRENCY || 'NGN').toUpperCase() === 'NGN' ? Number(process.env.CREDIT_PRICE || 0) : 0;
    return env > 0 ? env : null;
  }

  /** What the Buy credits sheet shows. Account numbers and addresses only once the person asked for one. */
  async overview(userId: string) {
    const [mine, price] = await Promise.all([this.accounts.findBy({ userId }), this.ngnBuyPrice()]);
    const provider = this.bankProvider();
    const open = provider ? await this.nairaBuyOpen(price) : false;
    const bank = mine.find((a) => a.provider === provider);
    const usdc = mine.find((a) => a.provider === 'usdc');
    const stellar = mine.find((a) => a.provider === 'stellar');
    return {
      bank: provider && price && open
        ? { enabled: true, pricePerCredit: price, account: bank ? { accountNumber: bank.address, bankName: bank.bankName, accountName: bank.accountName } : null }
        : { enabled: false, pricePerCredit: price, account: null },
      usdc: usdcDepositsEnabled() ? { enabled: true, address: usdc?.address ?? null } : { enabled: false, address: null },
      stellar: stellarDepositsEnabled()
        ? { enabled: true, address: stellarDepositAccount(), memo: stellar ? stellar.address.replace(/^memo:/, '') : null }
        : { enabled: false, address: null, memo: null },
      // Other chains: the person's wallet swaps to USDC and sends it to the company wallet there.
      wallets: { chains: enabledTopupChains(), tag: stellar ? stellar.address.replace(/^memo:/, '') : null },
    };
  }

  private async eligible(userId: string) {
    const user = await this.users.findOneByOrFail({ id: userId });
    if (!user.emailVerifiedAt) throw new AppError('email_unverified', 'Confirm your email first, then buy credits.', HttpStatus.FORBIDDEN);
    if (user.status !== 'active') throw new AppError('account_restricted', 'Your account is under review, so buying credits is paused.', HttpStatus.FORBIDDEN);
    return user;
  }

  // ---------- naira: a personal account number at Paystack (preferred) or Rubies ----------

  /** Which provider gives out account numbers: Paystack when it's switched on, else Rubies. */
  private bankProvider(): 'paystack' | 'rubies' | null {
    return paystackAccountsEnabled() ? 'paystack' : rubiesEnabled() ? 'rubies' : null;
  }

  async bankAccount(userId: string) {
    const provider = this.bankProvider();
    if (!provider || !(await this.ngnBuyPrice())) throw unavailable('Bank transfers are being set up. Please try again later.');
    if (!(await this.nairaBuyOpen(await this.ngnBuyPrice()))) throw unavailable('Buying credits with naira is paused while we update the exchange rate. Please try again later.');
    const have = await this.accounts.findOneBy({ userId, provider });
    if (have) return { accountNumber: have.address, bankName: have.bankName, accountName: have.accountName };
    const user = await this.eligible(userId);
    if (provider === 'paystack') return this.paystackAccount(user);
    const va = await this.rubies.createVirtualAccount(user.name);
    // Two taps at once: the unique (user, provider) index keeps the first, and we return that.
    await this.accounts.createQueryBuilder().insert().into(DepositAccount).values({ userId, provider: 'rubies', address: va.accountNumber, bankName: va.bankName, accountName: va.accountName }).orIgnore().execute();
    const saved = await this.accounts.findOneByOrFail({ userId, provider: 'rubies' });
    return { accountNumber: saved.address, bankName: saved.bankName, accountName: saved.accountName };
  }

  /**
   * A Paystack customer for this member, then a dedicated account number for that customer.
   * Paystack names the customer on every transfer into it, which is how deposits find their owner.
   */
  private async paystackAccount(user: User) {
    const [first, ...rest] = user.name.trim().split(/\s+/);
    const customer = await this.paystack.call<{ customer_code: string }>('/customer', {
      method: 'POST',
      body: JSON.stringify({ email: user.email, first_name: first, last_name: rest.join(' ') || first, metadata: { userId: user.id } }),
    });
    const dva = await this.paystack.call<{ account_number: string; account_name: string; bank: { name: string } }>('/dedicated_account', {
      method: 'POST',
      body: JSON.stringify({ customer: customer.customer_code, preferred_bank: process.env.PAYSTACK_DVA_BANK || 'wema-bank' }),
    });
    if (!/^\d{10}$/.test(dva.account_number ?? '')) throw unavailable('Bank transfers are being set up. Please try again later.');
    await this.accounts
      .createQueryBuilder()
      .insert()
      .into(DepositAccount)
      .values({ userId: user.id, provider: 'paystack', address: dva.account_number, bankName: dva.bank?.name ?? null, accountName: dva.account_name ?? null, externalRef: customer.customer_code })
      .orIgnore()
      .execute();
    const saved = await this.accounts.findOneByOrFail({ userId: user.id, provider: 'paystack' });
    return { accountNumber: saved.address, bankName: saved.bankName, accountName: saved.accountName };
  }

  /**
   * A transfer into a member's Paystack account number. The webhook only says it happened: the
   * amount, currency and customer are read back from Paystack with the secret key.
   */
  @OnEvent(PAYSTACK_ACCOUNT_CHARGE, { suppressErrors: false })
  async paystackCharge({ reference }: { reference: string }) {
    // Paystack doesn't know this reference (400/404): forged or mistaken, so there's nothing to credit.
    const tx = await this.fetchCharge(reference).catch((e: unknown) => {
      const upstream = upstreamStatus(e);
      if (upstream === 400 || upstream === 404) return null;
      throw e;
    });
    if (!tx) return;
    if (tx.reference !== reference || tx.status !== 'success' || tx.channel !== 'dedicated_nuban' || tx.currency?.toUpperCase() !== 'NGN') return;
    const code = tx.customer?.customer_code;
    const account = code ? await this.accounts.findOneBy({ provider: 'paystack', externalRef: code }) : null;
    const kobo = BigInt(tx.amount);
    const a = tx.authorization ?? {};
    const sender = [a.sender_name, a.sender_bank, a.sender_bank_account_number && `••••${a.sender_bank_account_number.slice(-4)}`].filter(Boolean).join(', ').slice(0, 160) || null;
    const naira = (Number(kobo) / 100).toFixed(2);
    if (!account) {
      this.log.warn(`Paystack transfer ${reference} for customer ${code ?? 'none'} matches no member`);
      await this.cases.open({ provider: 'paystack', externalId: reference, amount: naira, asset: 'NGN', sender, reason: `Bank transfer to an account number that matches no member (customer ${code ?? 'none'}).` });
      return;
    }
    const price = await this.ngnBuyPrice();
    if (!price || kobo <= 0n) {
      this.log.error(`Paystack deposit ${reference} of ${kobo} kobo for ${account.userId} has no buy price set. Credit it by hand.`);
      await this.cases.open({ provider: 'paystack', externalId: reference, userId: account.userId, amount: naira, asset: 'NGN', sender, reason: 'Bank transfer arrived while no naira buy price was set. Credit it by hand or refund it.' });
      return;
    }
    const rate = await this.arrivalNgnPrice(price);
    await this.credit(account.userId, 'paystack', reference, kobo, (kobo * USDC) / BigInt(Math.round(rate * 100)), rate.toFixed(2), sender);
  }

  private fetchCharge(reference: string) {
    return this.paystack.call<{
      status: string;
      reference: string;
      amount: number;
      currency: string;
      channel: string;
      customer?: { customer_code?: string };
      authorization?: { sender_name?: string; sender_bank?: string; sender_bank_account_number?: string };
    }>(`/transaction/verify/${encodeURIComponent(reference)}`);
  }

  /**
   * A Rubies callback. Always acknowledged (so Rubies stops retrying), but credits are added only
   * after Rubies confirms the payment and it matches one of our account numbers.
   */
  async rubiesCallback(cb: RubiesCallback) {
    const confirmed = await this.rubies.confirm(cb);
    if (!confirmed) {
      this.log.warn(`Rubies callback not confirmed: ref ${cb.paymentreference ?? 'none'}, account ${cb.craccount ?? 'none'}`);
      return { ok: true };
    }
    const kobo = nairaToKobo(confirmed.amount);
    const sessionId = confirmed.sessionId;
    const account = confirmed.account ? await this.accounts.findOneBy({ provider: 'rubies', address: confirmed.account }) : null;
    if (!kobo || !sessionId || !account) {
      this.log.warn(`Rubies callback skipped: amount ${confirmed.amount}, session ${sessionId ?? 'none'}, account ${confirmed.account ?? 'none'} (ours: ${Boolean(account)})`);
      return { ok: true };
    }
    const price = await this.ngnBuyPrice();
    const sender = [cb.originatorname, cb.bankname, cb.originatoraccountnumber && `••••${cb.originatoraccountnumber.slice(-4)}`].filter(Boolean).join(', ').slice(0, 160) || null;
    if (!price) {
      // Money arrived but there's no price to turn it into credits. Never guess: flag it for an admin.
      this.log.error(`Rubies deposit ${sessionId} of ${kobo} kobo for ${account.userId} has no buy price set. Credit it by hand.`);
      await this.cases.open({ provider: 'rubies', externalId: sessionId, userId: account.userId, amount: (Number(kobo) / 100).toFixed(2), asset: 'NGN', sender, reason: 'Bank transfer arrived while no naira buy price was set. Credit it by hand or refund it.' });
      return { ok: true };
    }
    const rate = await this.arrivalNgnPrice(price);
    const credits = (kobo * USDC) / BigInt(Math.round(rate * 100));
    await this.credit(account.userId, 'rubies', sessionId, kobo, credits, rate.toFixed(2), sender);
    return { ok: true };
  }

  // ---------- USDC, to a derived deposit address ----------

  async usdcAddress(userId: string) {
    if (!usdcDepositsEnabled()) throw unavailable('USDC deposits are being set up. Please try again later.');
    await this.eligible(userId);
    const have = await this.accounts.findOneBy({ userId, provider: 'usdc' });
    if (have) return { address: have.address };
    const [{ n }] = (await this.data.query(`SELECT nextval('deposit_derivation_seq')::int AS n`)) as { n: number }[];
    const owner = depositKeypair(process.env.DEPOSIT_SEED!, n).publicKey;
    const token = this.solana.ata(owner);
    // Create the token account now (platform pays the rent), so any wallet or exchange can send to it.
    const platform = this.solana.requirePlatform();
    await this.solana.send([createAssociatedTokenAccountIdempotentInstruction(platform.publicKey, token, owner, this.solana.usdcMint, this.solana.tokenProgram)]);
    const res = await this.accounts
      .createQueryBuilder()
      .insert()
      .into(DepositAccount)
      .values({ userId, provider: 'usdc', address: owner.toBase58(), tokenAccount: token.toBase58(), derivationIndex: n })
      .orIgnore()
      .execute();
    if (res.identifiers.length) await this.watch([owner.toBase58(), token.toBase58()]);
    const saved = await this.accounts.findOneByOrFail({ userId, provider: 'usdc' });
    return { address: saved.address };
  }

  /** Adds addresses to the Helius webhook, so deposits arrive within seconds. */
  private async watch(addresses: string[]) {
    const key = process.env.HELIUS_API_KEY;
    const id = process.env.HELIUS_WEBHOOK_ID;
    if (!key || !id) return;
    const url = `https://api.helius.xyz/v0/webhooks/${encodeURIComponent(id)}?api-key=${encodeURIComponent(key)}`;
    try {
      const current = (await (await fetch(url, { signal: AbortSignal.timeout(15_000) })).json()) as Record<string, unknown> & { accountAddresses?: string[] };
      const all = [...new Set([...(current.accountAddresses ?? []), ...addresses])];
      const { webhookURL, transactionTypes, webhookType, authHeader } = current;
      const res = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookURL, transactionTypes, webhookType, authHeader, accountAddresses: all }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) this.log.warn(`Helius webhook update: HTTP ${res.status}`);
    } catch (e) {
      // The "I've sent it" check still finds the deposit; the webhook just makes it instant.
      this.log.warn(`Helius webhook update failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Helius sends the auth header we set on the webhook. */
  validHeliusAuth(header: string | undefined) {
    const want = process.env.HELIUS_WEBHOOK_AUTH ?? '';
    if (want.length < 24 || !header) return false;
    const a = Buffer.from(want);
    const b = Buffer.from(header);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Helius webhook: only the signatures are used; every amount is read back from the chain. */
  async heliusWebhook(body: unknown) {
    const txs = Array.isArray(body) ? body : [];
    const signatures = txs.map((t) => (t && typeof t === 'object' ? (t as { signature?: unknown }).signature : null)).filter((s): s is string => typeof s === 'string').slice(0, 100);
    for (const sig of signatures) await this.processSignature(sig).catch((e) => this.log.warn(`Helius ${sig}: ${e instanceof Error ? e.message : String(e)}`));
    return { ok: true };
  }

  /** "I've sent it": looks at the latest transactions to this person's address. */
  async checkUsdc(userId: string) {
    const account = await this.accounts.findOneBy({ userId, provider: 'usdc' });
    if (!account?.tokenAccount) throw notFound('deposit address');
    const sigs = await this.solana.connection.getSignaturesForAddress(new PublicKey(account.tokenAccount), { limit: 20 }, 'confirmed');
    let found = 0n;
    for (const s of sigs) if (!s.err) found += await this.processSignature(s.signature, userId);
    return { credited: toUsd(found) };
  }

  /** Credits whatever USDC this transaction brought to our deposit addresses. Returns the amount for `forUser`. */
  private async processSignature(signature: string, forUser?: string) {
    const tx = await this.solana.connection.getParsedTransaction(signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    if (!tx) return 0n;
    const owners = new Set(
      tx.meta?.postTokenBalances?.map((b) => b.owner).filter((o): o is string => Boolean(o)) ?? [],
    );
    if (!owners.size) return 0n;
    const ours = await this.accounts.find({ where: [...owners].map((address) => ({ provider: 'usdc' as const, address })) });
    if (!ours.length) return 0n;
    const received = usdcReceived(tx, this.solana.usdcMint.toBase58(), new Set(ours.map((a) => a.address)));
    let mine = 0n;
    for (const a of ours) {
      const amount = received.get(a.address);
      if (!amount) continue;
      const fresh = await this.credit(a.userId, 'usdc', `${signature}:${a.address}`, amount, amount, '1', null);
      if (fresh) await this.accounts.update({ id: a.id, sweepDueAt: IsNull() }, { sweepDueAt: new Date() });
      if (a.userId === forUser) mine += fresh ? amount : 0n;
    }
    return mine;
  }

  /**
   * Moves deposited USDC to the treasury. The deposit address signs as owner; the platform key
   * pays the fee, so deposit addresses never need SOL. Runs a few at a time.
   */
  @Cron(CronExpression.EVERY_30_MINUTES)
  async sweep() {
    if (!usdcDepositsEnabled() || !this.solana.platform || !this.solana.treasury) return;
    const due = await this.accounts.find({ where: { provider: 'usdc', sweepDueAt: Not(IsNull()), updatedAt: LessThan(new Date(Date.now() - 60_000)) }, take: 20 });
    const treasuryToken = this.solana.ata(this.solana.treasury);
    for (const a of due) {
      try {
        const owner = depositKeypair(process.env.DEPOSIT_SEED!, a.derivationIndex!);
        if (owner.publicKey.toBase58() !== a.address) {
          this.log.error(`Deposit address ${a.address} doesn't match its derivation. Check DEPOSIT_SEED.`);
          continue;
        }
        const from = new PublicKey(a.tokenAccount!);
        const balance = (await this.solana.tokenAccountBalance(from)) ?? 0n;
        if (balance > 0n) {
          const sig = await this.solana.send(
            [
              createAssociatedTokenAccountIdempotentInstruction(this.solana.platform.publicKey, treasuryToken, this.solana.treasury, this.solana.usdcMint, this.solana.tokenProgram),
              createTransferCheckedInstruction(from, this.solana.usdcMint, treasuryToken, owner.publicKey, balance, USDC_DECIMALS, [], this.solana.tokenProgram),
            ],
            [owner],
          );
          this.log.log(`Swept ${toUsd(balance)} USDC from ${a.address}: ${sig}`);
        }
        await this.accounts.update({ id: a.id }, { sweepDueAt: null });
      } catch (e) {
        this.log.warn(`Sweep ${a.address}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  // ---------- USDC on Stellar: the treasury account plus a personal memo ----------

  /** This person's memo. Every Stellar deposit goes to the same account; the memo says whose it is. */
  async stellarMemo(userId: string) {
    const account = stellarDepositAccount();
    if (!account) throw unavailable('Stellar deposits are being set up. Please try again later.');
    await this.eligible(userId);
    return { address: account, memo: await this.memo(userId) };
  }

  /** This person's memo number, made on first use. It also tags their top-ups on other chains. */
  private async memo(userId: string) {
    const have = await this.accounts.findOneBy({ userId, provider: 'stellar' });
    if (have) return have.address.replace(/^memo:/, '');
    await this.eligible(userId);
    const [{ n }] = (await this.data.query(`SELECT nextval('stellar_memo_seq')::bigint AS n`)) as { n: string }[];
    await this.accounts.createQueryBuilder().insert().into(DepositAccount).values({ userId, provider: 'stellar', address: memoKey(String(n)) }).orIgnore().execute();
    const saved = await this.accounts.findOneByOrFail({ userId, provider: 'stellar' });
    return saved.address.replace(/^memo:/, '');
  }

  // ---------- USDC from a wallet on another chain, tagged with the person's memo ----------

  /** The chains on and this person's tag. */
  async walletTopup(userId: string) {
    const chains = enabledTopupChains();
    if (!chains.length) throw unavailable('Paying from other chains is being set up. Please try again later.');
    await this.eligible(userId);
    return { tag: await this.memo(userId), chains };
  }

  /**
   * The app sends the transaction id right after the wallet sends it, and again while it confirms.
   * Credits once the chain shows a USDC transfer to our wallet there, carrying this person's tag.
   */
  async confirmWalletTopup(userId: string, chainId: string, txId: string) {
    const r = await this.settleWalletTopup(userId, chainId, txId);
    if (r.status === 'pending') {
      // Remember it, so the job below credits it even if the app is closed before it confirms.
      await this.pendingTopups.createQueryBuilder().insert().into(PendingTopup).values({ userId, chain: chainId as PendingTopup['chain'], txId: r.id }).orIgnore().execute();
    } else {
      await this.pendingTopups.delete({ chain: chainId as PendingTopup['chain'], txId: r.id });
    }
    return { status: r.status, credits: r.credits };
  }

  /** Re-checks reported top-ups the chain hadn't confirmed yet. Gives up after a day. */
  @Cron(CronExpression.EVERY_MINUTE)
  async recheckWalletTopups() {
    if (process.env.SCHEDULED_JOBS === 'false') return;
    const due = await this.pendingTopups.find({ order: { updatedAt: 'ASC' }, take: 25 });
    for (const p of due) {
      try {
        const r = await this.settleWalletTopup(p.userId, p.chain, p.txId);
        if (r.status !== 'pending') await this.pendingTopups.delete({ id: p.id });
        else if (Date.now() - p.createdAt.getTime() > 86_400_000) {
          this.log.warn(`Top-up ${p.txId} on ${p.chain} still unconfirmed after a day; dropped. The person can report it again.`);
          await this.pendingTopups.delete({ id: p.id });
        } else await this.pendingTopups.update({ id: p.id }, { attempts: p.attempts + 1 });
      } catch (e) {
        // Not a valid top-up after all (wrong tag, failed, too small): nothing to credit.
        this.log.warn(`Top-up ${p.txId} on ${p.chain}: ${e instanceof Error ? e.message : String(e)}`);
        await this.pendingTopups.delete({ id: p.id });
      }
    }
  }

  private async settleWalletTopup(userId: string, chainId: string, txId: string) {
    const chain = topupChain(chainId);
    const treasury = chain ? topupTreasury(chain) : null;
    if (!chain || !treasury) throw new AppError('chain_off', 'That network isn’t available for top-ups.', HttpStatus.BAD_REQUEST);
    const id = chain.kind === 'evm' ? txId.trim().toLowerCase() : txId.trim();
    if (chain.kind === 'evm' ? !/^0x[0-9a-f]{64}$/.test(id) : !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(id)) {
      throw new AppError('invalid_tx', 'That doesn’t look like a transaction id.', HttpStatus.BAD_REQUEST);
    }
    const have = await this.accounts.findOneBy({ userId, provider: 'stellar' });
    if (!have) throw notFound('top-up tag');
    const tag = have.address.replace(/^memo:/, '');
    const done = await this.deposits.findOneBy({ provider: chain.id, externalId: id });
    if (done) {
      if (done.userId !== userId) throw new AppError('invalid_tx', 'That top-up belongs to another account.', HttpStatus.BAD_REQUEST);
      return { status: 'credited' as const, credits: toUsd(done.credits), id };
    }
    let check;
    try {
      check = chain.kind === 'evm' ? await checkEvmTopup(chain, treasury, id, tag) : await checkSolanaTopup(chain, treasury, id, tag);
    } catch (e) {
      this.log.warn(`Top-up check on ${chain.name} failed: ${e instanceof Error ? e.message : String(e)}`);
      return { status: 'pending' as const, credits: 0, id };
    }
    if (check.status === 'pending') return { status: 'pending' as const, credits: 0, id };
    if (check.status === 'invalid') throw new AppError('invalid_topup', check.reason, HttpStatus.BAD_REQUEST);
    if (check.units < USDC) {
      this.log.warn(`Top-up ${id} on ${chain.name} of ${toUsd(check.units)} USDC is under the 1-credit minimum; refund it manually.`);
      await this.cases.open({ provider: chain.id, externalId: id, userId, amount: toUsd(check.units).toFixed(6), asset: 'USDC', sender: check.from, memo: tag, reason: `Under the 1-credit minimum on ${chain.name}; not credited.` });
      throw new AppError('below_minimum', 'That’s less than 1 USDC, the smallest top-up. Email us with the transaction id for a refund.', HttpStatus.BAD_REQUEST);
    }
    await this.credit(userId, chain.id, id, check.units, check.units, '1', check.from);
    return { status: 'credited' as const, credits: toUsd(check.units), id };
  }

  private stellarBusy = false;

  /**
   * Reads new payments into the deposit account from Horizon, from where the last scan stopped, and
   * credits each USDC payment whose memo belongs to someone. Each payment credits once (its operation
   * id is the deposit's id).
   * Returns what was newly credited, per person.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async pollStellar() {
    const account = stellarDepositAccount();
    if (!account || this.stellarBusy || process.env.SCHEDULED_JOBS === 'false') return new Map<string, bigint>();
    return this.scanStellar(account);
  }

  private async scanStellar(account: string) {
    const credited = new Map<string, bigint>();
    this.stellarBusy = true;
    try {
      const saved = await this.settings.get<{ account: string; token: string } | undefined>(STELLAR_CURSOR);
      if (saved?.account !== account || !saved.token) {
        // First run (or a new deposit account): the latest page, then carry on from its newest payment.
        const page = await this.horizonPayments(account, 'order=desc');
        if (!page) return credited;
        await this.creditArrivals(page, account, credited);
        const newest = page[0]?.paging_token;
        if (newest) await this.settings.set(STELLAR_CURSOR, { account, token: newest });
        return credited;
      }
      // Every payment since the cursor, oldest first. The cursor moves only after a page is fully
      // credited, so a crash or a Horizon outage picks up where it stopped and nothing is skipped.
      let token = saved.token;
      for (let i = 0; i < STELLAR_MAX_PAGES; i++) {
        const page = await this.horizonPayments(account, `order=asc&cursor=${encodeURIComponent(token)}`);
        if (!page?.length) break;
        await this.creditArrivals(page, account, credited);
        token = page[page.length - 1].paging_token ?? token;
        await this.settings.set(STELLAR_CURSOR, { account, token });
        if (page.length < STELLAR_PAGE) break;
      }
    } catch (e) {
      this.log.warn(`Stellar deposit scan failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.stellarBusy = false;
    }
    return credited;
  }

  /** One page of payments into the deposit account from Horizon, or null if Horizon refused. */
  private async horizonPayments(account: string, query: string) {
    const res = await fetch(`${horizonUrl()}/accounts/${account}/payments?${query}&limit=${STELLAR_PAGE}&join=transactions`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      this.log.warn(`Horizon payments: HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as { _embedded?: { records?: HorizonPayment[] } };
    return body._embedded?.records ?? [];
  }

  /** Credits each USDC payment in `records` whose memo belongs to someone, adding it to `credited`. */
  private async creditArrivals(records: HorizonPayment[], account: string, credited: Map<string, bigint>) {
    const uncredited = stellarUncredited(records, account);
    const arrivals = stellarArrivals(records, account);
    if (!arrivals.length && !uncredited.length) return;
    const memos = [...new Set([...arrivals, ...uncredited].map((a) => a.memo).filter((m): m is string => !!m))];
    const owners = memos.length ? await this.accounts.find({ where: memos.map((m) => ({ provider: 'stellar' as const, address: memoKey(m) })) }) : [];
    const ownerOf = (memo: string | null) => (memo ? owners.find((o) => o.address === memoKey(memo)) : undefined);
    for (const u of uncredited) {
      // XLM or another coin, not USDC: the treasury holds USDC only, so it's never credited. Queued for a refund.
      await this.cases.open({
        provider: 'stellar',
        externalId: u.id,
        userId: ownerOf(u.memo)?.userId ?? null,
        amount: u.amount,
        asset: u.asset.split(':')[0],
        sender: u.from,
        memo: u.memo,
        reason: `Not USDC (${u.asset}), so it wasn't credited.`,
      });
    }
    for (const a of arrivals) {
      const owner = ownerOf(a.memo);
      if (!owner) {
        // No memo, or one that isn't anyone's: the money is in the treasury. Queued for a refund.
        await this.cases.open({
          provider: 'stellar',
          externalId: a.id,
          amount: toUsd(a.amount).toFixed(6),
          asset: 'USDC',
          sender: a.from,
          memo: a.memo,
          reason: a.memo ? `Unknown memo ${a.memo}; matches no member.` : 'No memo, so it matches no member.',
        });
        continue;
      }
      if (await this.credit(owner.userId, 'stellar', a.id, a.amount, a.amount, '1', a.from)) credited.set(owner.userId, (credited.get(owner.userId) ?? 0n) + a.amount);
    }
  }

  /** "I've sent it" for Stellar: scans now instead of waiting for the next minute. */
  async checkStellar(userId: string) {
    const account = stellarDepositAccount();
    if (!account) throw unavailable('Stellar deposits are being set up. Please try again later.');
    if (!(await this.accounts.existsBy({ userId, provider: 'stellar' }))) throw notFound('deposit memo');
    const credited = this.stellarBusy ? new Map<string, bigint>() : await this.scanStellar(account);
    return { credited: toUsd(credited.get(userId) ?? 0n) };
  }

  // ---------- Klyro: pay from a Klyro wallet ----------

  /** What the app needs to run Klyro Connect: on or off, the app id, the popup host and the limits. */
  klyroConfig() {
    const address = stellarDepositAccount();
    if (!klyroEnabled() || !address) return { enabled: false as const };
    return { enabled: true as const, appId: klyroAppId(), connectUrl: klyroConnectUrl(), address, asset: 'USDC' as const, minUsdc: 1, maxUsdc: KLYRO_MAX_USDC };
  }

  /**
   * Links this person's Klyro wallet, so it can take withdrawals. Only one wallet per person, and a wallet
   * belongs to one account, so nobody can send another person's withdrawals to themselves by linking it.
   */
  async linkKlyroWallet(userId: string, address: string) {
    if (!klyroEnabled()) throw unavailable('Klyro payments are not open yet.');
    const a = address.trim();
    if (!StrKey.isValidEd25519PublicKey(a) && !StrKey.isValidContract(a)) throw new AppError('invalid_wallet', 'That isn’t a Stellar wallet address.', HttpStatus.BAD_REQUEST);
    const have = await this.accounts.findOneBy({ userId, provider: 'klyro' });
    if (have && have.address !== a) throw new AppError('wallet_linked', 'This account already has a Klyro wallet linked.', HttpStatus.CONFLICT);
    if (!have) {
      // Withdrawals go to this wallet and can't be reversed: Klyro must confirm it's one of its wallets.
      const acct = await klyroAccount(a).catch((e: unknown) => {
        this.log.warn(`Klyro account check for ${a} failed: ${e instanceof Error ? e.message : String(e)}`);
        throw unavailable('Klyro couldn’t confirm that wallet right now. Try again in a moment.');
      });
      if (!acct.isKlyro) throw new AppError('not_klyro', 'That isn’t a Klyro wallet. Tap Connect my Klyro wallet to link yours.', HttpStatus.BAD_REQUEST);
      await this.accounts.createQueryBuilder().insert().into(DepositAccount).values({ userId, provider: 'klyro', address: a }).orIgnore().execute();
    }
    const owner = await this.accounts.findOneBy({ provider: 'klyro', address: a });
    if (!owner || owner.userId !== userId) throw new AppError('wallet_taken', 'That wallet is linked to another account.', HttpStatus.CONFLICT);
    return { address: a };
  }

  /**
   * One payment, asked for by the person: a one-time reference for one amount, valid for 30 minutes, and a
   * Klyro payment request that pays it to our account, holding the reference. The app asks for this
   * as soon as an amount is entered, so the Klyro popup opens straight from the Pay tap.
   */
  async createKlyroIntent(userId: string, amount: number) {
    const account = stellarDepositAccount();
    if (!klyroEnabled() || !account) throw unavailable('Klyro payments are not open yet.');
    const units = stellarAmountToUnits(String(amount));
    if (!units || units < USDC || amount > KLYRO_MAX_USDC) {
      throw new AppError('invalid_amount', `Enter between 1 and ${KLYRO_MAX_USDC.toLocaleString('en-US')} USDC.`, HttpStatus.BAD_REQUEST);
    }
    const reference = randomToken(16);
    const expiresAt = new Date(Date.now() + 30 * 60_000);
    let request;
    try {
      request = await createKlyroPaymentRequest({ to: account, amount: String(amount), reference, memo: `${(amount * 10).toLocaleString('en-US')} Stake-Sync credits`, expiresInSecs: 30 * 60 });
    } catch (e) {
      this.log.warn(`Klyro request failed: ${e instanceof Error ? e.message : String(e)}`);
      throw unavailable('Klyro couldn’t prepare this payment. Try again in a moment.');
    }
    await this.klyroIntents.save(this.klyroIntents.create({ userId, reference, amountUnits: units, expiresAt, usedAt: null, requestId: request.id }));
    return { reference, requestId: request.id, to: account, asset: 'USDC' as const, amount: String(amount), expiresAt: expiresAt.toISOString() };
  }

  /**
   * The app reports the Stellar hash and the reference of a Klyro payment. Credits once, after:
   * - Klyro's record of this reference's payment request says it was paid, in this transaction, and
   * - Stellar shows that transaction moved exactly the amount asked, in USDC, from the paying wallet to us.
   * A Klyro wallet is a contract, so its payment carries no memo; a memo match on Stellar is also accepted.
   */
  async confirmKlyro(userId: string, hash: string, reference: string) {
    if (!klyroEnabled() || !stellarDepositAccount()) throw unavailable('Klyro payments are not open yet.');
    const intent = await this.klyroIntents.findOneBy({ reference, userId });
    // Klyro's request expires with the intent, so a paid request was paid in time: an unused intent stays
    // confirmable for a week, in case Stellar or the browser was slow.
    if (!intent || intent.usedAt || intent.expiresAt.getTime() + 7 * 86_400_000 < Date.now()) {
      throw new AppError('payment_expired', 'That payment has expired. Start it again.', HttpStatus.BAD_REQUEST);
    }
    return this.settleKlyro(intent, hash);
  }

  /**
   * Admin recovery for a Klyro payment that went through but wasn't credited: everything comes from Klyro's
   * record of the request (the transaction, the wallet, and our reference), then is checked on Stellar.
   */
  async recoverKlyro(requestId: string) {
    if (!klyroEnabled()) throw unavailable('Klyro payments are not open yet.');
    const req = await getKlyroPaymentRequest(requestId).catch((e: unknown) => {
      throw new AppError('klyro_lookup_failed', e instanceof Error ? e.message : String(e), HttpStatus.BAD_GATEWAY);
    });
    if (req.status !== 'paid' || !req.paidTx) throw new AppError('not_paid', `Klyro says this request is ${req.status || 'unknown'}, not paid.`, HttpStatus.BAD_REQUEST);
    const intent = (await this.klyroIntents.findOneBy({ requestId })) ?? (req.reference ? await this.klyroIntents.findOneBy({ reference: req.reference }) : null);
    if (!intent) throw new AppError('no_intent', 'No Stake-Sync top-up matches that Klyro request.', HttpStatus.NOT_FOUND);
    if (intent.usedAt) {
      const done = await this.deposits.findOneBy({ provider: 'klyro', externalId: req.paidTx.toLowerCase() });
      if (done) return { status: 'credited' as const, credits: toUsd(done.credits), userId: done.userId };
    }
    if (!intent.requestId) await this.klyroIntents.update({ id: intent.id }, { requestId });
    const r = await this.settleKlyro({ ...intent, requestId }, req.paidTx);
    return { ...r, userId: intent.userId };
  }

  /**
   * Admin recovery by transaction hash, for a top-up whose Klyro request id was never stored: an admin names
   * the member, Stellar must show exactly one USDC sender paying us in that transaction, and the amount must
   * match one of that member's unused top-ups. The deposit stays unique per hash.
   */
  async recoverKlyroByHash(member: string, hash: string) {
    if (!klyroEnabled()) throw unavailable('Klyro payments are not open yet.');
    // The member, by @handle or email.
    const m = member.trim().replace(/^@/, '');
    const user = m.includes('@')
      ? await this.users.createQueryBuilder('u').where('LOWER(u.email) = LOWER(:m)', { m }).getOne()
      : await this.users.findOneBy({ handle: m });
    if (!user) throw new AppError('no_member', 'No member has that handle or email.', HttpStatus.NOT_FOUND);
    const userId = user.id;
    const account = stellarDepositAccount()!;
    const id = hash.trim().toLowerCase();
    const done = await this.deposits.findOneBy({ provider: 'klyro', externalId: id });
    if (done) {
      if (done.userId !== userId) throw new AppError('invalid_tx', 'That payment was already credited to another member.', HttpStatus.CONFLICT);
      return { status: 'credited' as const, credits: toUsd(done.credits), already: true };
    }
    // Klyro knows which request a transaction paid: settle it through that request when it can.
    const intent = await this.klyroIntentForTx(id).catch(() => null);
    if (intent) {
      if (intent.userId !== userId) throw new AppError('invalid_tx', 'Klyro says that payment was for another member’s top-up.', HttpStatus.CONFLICT);
      const r = await this.settleKlyro(intent, id);
      if (r.status !== 'credited') throw new AppError('not_confirmed', 'Klyro or Stellar hasn’t confirmed that payment yet. Try again in a minute.', HttpStatus.CONFLICT);
      await this.cases.closeCredited('klyro', id, 'Credited with Recover a Klyro payment.');
      return { status: 'credited' as const, credits: r.credits, already: false };
    }
    // Otherwise: one USDC sender paying us in that transaction, and an unused top-up of the member's that it fits.
    const check = await checkKlyroPayment(id, account);
    if (check.status !== 'ok') throw new AppError('invalid_topup', check.reason, HttpStatus.BAD_REQUEST);
    const unused = await this.klyroIntents.find({ where: { userId, usedAt: IsNull() }, order: { createdAt: 'DESC' }, take: 50 });
    const fit = unused.find((i) => klyroReceivedFits(i.amountUnits, check.units));
    if (!fit) throw new AppError('no_intent', 'That member has no unused Klyro top-up for this amount.', HttpStatus.NOT_FOUND);
    await this.credit(userId, 'klyro', id, check.units, fit.amountUnits, '1', check.from);
    await this.klyroIntents.update({ id: fit.id, usedAt: IsNull() }, { usedAt: new Date() });
    this.log.log(`Klyro top-up ${id} recovered by hash for ${userId}`);
    await this.cases.closeCredited('klyro', id, 'Credited with Recover a Klyro payment.');
    return { status: 'credited' as const, credits: toUsd(fit.amountUnits), already: false };
  }

  /** The top-up a Klyro transaction paid, from Klyro's record (by request id, or our reference). */
  private async klyroIntentForTx(hash: string) {
    const req = await findKlyroRequestByTx(hash);
    if (!req) return null;
    const intent = (await this.klyroIntents.findOneBy({ requestId: req.id })) ?? (req.reference ? await this.klyroIntents.findOneBy({ reference: req.reference }) : null);
    if (!intent) return null;
    if (!intent.requestId) {
      await this.klyroIntents.update({ id: intent.id }, { requestId: req.id });
      intent.requestId = req.id;
    }
    return intent;
  }

  /**
   * Klyro watch: every 5 minutes, the latest USDC arrivals from contract wallets (Klyro pays from one, with
   * no memo) that are over 10 minutes old and not credited. Each is matched to a top-up through Klyro's
   * record and credited; one that can't be matched goes to Refunds with its transaction hash, and the
   * member filled in when exactly one of their unused top-ups is for that amount.
   */
  @Cron('0 */5 * * * *')
  async watchKlyro() {
    const account = stellarDepositAccount();
    if (!account || !klyroEnabled() || process.env.SCHEDULED_JOBS === 'false') return;
    try {
      const page = await this.horizonPayments(account, 'order=desc');
      if (!page) return;
      const now = Date.now();
      for (const a of stellarContractArrivals(page, account)) {
        const age = now - a.at.getTime();
        if (age < 10 * 60_000 || age > 7 * 86_400_000) continue;
        if (await this.deposits.existsBy({ provider: 'klyro', externalId: a.hash })) continue;
        if (await this.cases.exists('klyro', a.hash)) continue;
        await this.reconcileKlyroArrival(a);
      }
    } catch (e) {
      this.log.warn(`Klyro watch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Klyro's payment.confirmed webhook: the fast path. Signed with KLYRO_WEBHOOK_SECRET (off without it).
   * It only tells us which request was paid; settleKlyro still checks Klyro's record and Stellar before
   * crediting, once. Anything it can't settle yet is left to the member's confirm and the Klyro watch.
   */
  async klyroWebhook(raw: Buffer | undefined, signature: string | undefined) {
    const secret = process.env.KLYRO_WEBHOOK_SECRET;
    if (!secret || !klyroEnabled()) throw notFound('webhook');
    const body = raw?.toString('utf8') ?? '';
    if (!verifyKlyroWebhook(body, signature, secret)) throw new AppError('bad_signature', 'Invalid signature.', HttpStatus.UNAUTHORIZED);
    let event: string | undefined;
    let data: { requestId?: string; tx?: string } | undefined;
    try {
      ({ event, data } = JSON.parse(body) as { event?: string; data?: { requestId?: string; tx?: string } });
    } catch {
      throw new AppError('bad_body', 'Not JSON.', HttpStatus.BAD_REQUEST);
    }
    if (event !== 'payment.confirmed' || !data?.requestId || !data.tx || !/^[0-9a-fA-F]{64}$/.test(data.tx)) return { ok: true };
    const intent = await this.klyroIntents.findOneBy({ requestId: data.requestId });
    if (!intent || intent.usedAt) return { ok: true };
    try {
      const r = await this.settleKlyro(intent, data.tx);
      if (r.status === 'credited') this.log.log(`Klyro webhook credited ${data.tx.toLowerCase()} to ${intent.userId}`);
    } catch (e) {
      // A payment that can't be credited still lands in Refunds through the Klyro watch.
      this.log.warn(`Klyro webhook couldn't credit ${data.tx}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { ok: true };
  }

  private async reconcileKlyroArrival(a: ContractArrival) {
    // Klyro's record says which request this transaction paid: credit it through that request.
    const intent = await this.klyroIntentForTx(a.hash).catch((e: unknown) => {
      this.log.warn(`Klyro lookup for ${a.hash} failed: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    if (intent === undefined) return; // Klyro unreachable: try again on the next run, no case yet.
    if (intent && !intent.usedAt) {
      try {
        const r = await this.settleKlyro(intent, a.hash);
        if (r.status === 'credited') {
          this.log.log(`Klyro watch credited ${a.hash} to ${intent.userId}`);
          return;
        }
        if (r.status === 'pending') return;
      } catch (e) {
        this.log.warn(`Klyro watch couldn't credit ${a.hash}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // Unused top-ups this payment could be for, made in the 2 days before it.
    const recent = await this.klyroIntents.find({ where: { usedAt: IsNull(), createdAt: MoreThan(new Date(a.at.getTime() - 2 * 86_400_000)) }, order: { createdAt: 'DESC' }, take: 100 });
    const owners = intent ? [intent.userId] : [...new Set(recent.filter((i) => i.createdAt <= a.at && klyroReceivedFits(i.amountUnits, a.amount)).map((i) => i.userId))];
    await this.cases.open({
      provider: 'klyro',
      externalId: a.hash,
      userId: owners.length === 1 ? owners[0] : null,
      amount: toUsd(a.amount).toFixed(6),
      asset: 'USDC',
      sender: a.from,
      memo: null,
      reason: intent
        ? 'Klyro says this paid a member’s top-up, but it couldn’t be credited automatically. Check the amount, then credit it.'
        : owners.length === 1
          ? 'Klyro payment with no matching request. One member had an unused top-up for this amount: check, then credit it.'
          : owners.length > 1
            ? `Klyro payment with no matching request. ${owners.length} members had unused top-ups for this amount: use Recover a Klyro payment for the right one.`
            : 'Klyro payment that matches no top-up. Refund it to the sender, or credit it if you know whose it is.',
    });
  }

  private async settleKlyro(intent: KlyroIntent, hash: string) {
    const account = stellarDepositAccount()!;
    const userId = intent.userId;
    const id = hash.trim().toLowerCase();
    const done = await this.deposits.findOneBy({ provider: 'klyro', externalId: id });
    if (done) {
      if (done.userId !== userId) throw new AppError('invalid_tx', 'That payment belongs to another account.', HttpStatus.BAD_REQUEST);
      return { status: 'credited' as const, credits: toUsd(done.credits) };
    }
    let check;
    let received: bigint | null = null;
    try {
      check = await checkKlyroPayment(id, account, undefined, intent.reference);
      if (check.status === 'ok' && !check.byReference) {
        // No memo (a contract wallet): Klyro must say this request was paid in this transaction, and by whom.
        if (!intent.requestId) throw new AppError('invalid_topup', 'That payment doesn’t carry the reference for this top-up. Contact support with the transaction hash.', HttpStatus.BAD_REQUEST);
        const req = await getKlyroPaymentRequest(intent.requestId);
        if (req.status !== 'paid' || !req.paidBy) return { status: 'pending' as const, credits: 0 };
        if (req.paidTx?.toLowerCase() !== id) throw new AppError('invalid_topup', 'That transaction isn’t the one that paid this top-up.', HttpStatus.BAD_REQUEST);
        // The member paid the full amount; Klyro may keep 0.5% of it on the way, so less reaches us.
        const paid = stellarAmountToUnits(req.paidAmount ?? req.amount ?? '');
        if (paid !== null && paid !== intent.amountUnits) throw new AppError('invalid_topup', 'That payment isn’t the amount you asked Klyro to send. Contact support with the transaction hash.', HttpStatus.BAD_REQUEST);
        received = req.receivedAmount ? stellarAmountToUnits(req.receivedAmount) : null;
        check = await checkKlyroPayment(id, account, req.paidBy);
      }
    } catch (e) {
      if (e instanceof AppError) throw e;
      this.log.warn(`Klyro check failed: ${e instanceof Error ? e.message : String(e)}`);
      return { status: 'pending' as const, credits: 0 };
    }
    if (check.status === 'pending') return { status: 'pending' as const, credits: 0 };
    if (check.status === 'invalid') throw new AppError('invalid_topup', check.reason, HttpStatus.BAD_REQUEST);
    // What reached us must be what Klyro says it delivered (or, without that, the amount less at most its fee).
    const fits = received !== null ? check.units === received && klyroReceivedFits(intent.amountUnits, received) : klyroReceivedFits(intent.amountUnits, check.units);
    if (!fits) {
      throw new AppError('invalid_topup', 'That payment isn’t the amount you asked Klyro to send. Contact support with the transaction hash.', HttpStatus.BAD_REQUEST);
    }
    // Credit what the member paid; the deposit records what reached the treasury (Klyro's fee is ours to absorb).
    await this.credit(userId, 'klyro', id, check.units, intent.amountUnits, '1', check.from);
    // Used only after crediting: if this fails part way, the payment is still credited once (the deposit is unique).
    await this.klyroIntents.update({ id: intent.id, usedAt: IsNull() }, { usedAt: new Date() });
    await this.cases.closeCredited('klyro', id, 'Confirmed with Klyro and credited automatically.');
    return { status: 'credited' as const, credits: toUsd(intent.amountUnits) };
  }

  // ---------- shared ----------

  /** Records the deposit and adds bought credits, once. Returns false if it was already credited. */
  private async credit(userId: string, provider: DepositProvider, externalId: string, amountMinor: bigint, credits: bigint, rate: string, sender: string | null) {
    if (credits <= 0n) return false;
    const fresh = await this.data.transaction(async (m) => {
      const res = await m.createQueryBuilder().insert().into(Deposit).values({ userId, provider, externalId, amountMinor, credits, rate, sender }).orIgnore().execute();
      if (!res.identifiers.length || !res.identifiers[0]) return false;
      await m
        .createQueryBuilder()
        .insert()
        .into(CreditEntry)
        .values({ userId, challengeId: null, kind: 'purchase', bucket: 'bought', amount: credits, ref: `deposit:${provider}:${externalId}` })
        .orIgnore()
        .execute();
      return true;
    });
    if (!fresh) return false;
    const chain = topupChain(provider);
    const what = chain ? `${toUsd(amountMinor).toFixed(2)} USDC on ${chain.name}` : provider === 'usdc' || provider === 'stellar' || provider === 'klyro' ? `${toUsd(amountMinor).toFixed(2)} USDC` : `₦${(Number(amountMinor) / 100).toLocaleString('en', { minimumFractionDigits: 2 })}`;
    await this.notifications.notify(userId, {
      kind: 'reward',
      title: `${toUsd(credits).toLocaleString('en-US', { maximumFractionDigits: 2 })} credits added`,
      body: `We received ${what}. Your bought credits are ready to stake in bought-credit challenges, and you can withdraw them.`,
      href: '/wallet',
      dedupeKey: `deposit:${provider}:${externalId}`,
    });
    return true;
  }
}
