import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from '@solana/spl-token';
import { Keypair, PublicKey, type ParsedTransactionWithMeta } from '@solana/web3.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { DataSource, In, IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';
import { AppError, errMsg, notFound, unavailable } from '../../common/errors.js';
import { toUsd, USDC } from '../../common/money.js';
import { SettingsService } from '../../core/settings.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CreditEntry, Deposit, DepositAccount, LinqOrderRecord, type DepositProvider } from '../payments/entities/payment.entities.js';
import { SolanaService } from '../payments/solana/solana.service.js';
import { USDC_DECIMALS } from '../payments/solana/stake-sync.constants.js';
import { User } from '../users/entities/user.entities.js';
import { PAYSTACK_ACCOUNT_CHARGE, paystackAccountsEnabled, PaystackService, upstreamStatus } from './paystack.service.js';
import { nairaToKobo, RubiesService, rubiesEnabled, type RubiesCallback } from './rubies.service.js';
import { linqCustomerRef, linqEnabled, linqOutcome, LinqService, parseLinqEvent, validLinqSignature, type LinqWebhookEvent } from './linq.service.js';
import { horizonUrl, memoKey, stellarArrivals, stellarDepositAccount, stellarDepositsEnabled, type HorizonPayment, type StellarArrival } from './stellar-deposits.js';

/** Settings key holding where the Stellar deposit scan left off: `{ account, token }` (Horizon paging token). */
const STELLAR_CURSOR = 'stellar_deposit_cursor';
/** Horizon's largest page, and how many pages one scan reads before leaving the rest for the next minute. */
const STELLAR_PAGE = 200;
const STELLAR_MAX_PAGES = 10;

/** Smallest and largest naira order, in USDC (= credits). */
const nairaMin = () => Number(process.env.LINQ_MIN_USD || 1);
const nairaMax = () => Number(process.env.LINQ_MAX_USD || 500);
/** How long after creating an order a Linq delivery can still be matched to it by amount. */
const LINQ_MATCH_WINDOW_MS = 48 * 3600_000;

/** A Nigerian mobile number as 11 local digits (08031234567), or null. */
export function nigerianPhone(raw: string) {
  const d = (raw ?? '').replace(/[\s\-()]/g, '').replace(/^\+?234/, '0');
  return /^0[789][01]\d{8}$/.test(d) ? d : null;
}

/**
 * The open Linq order a memo-less USDC arrival pays, when exactly one fits: created before it
 * landed and within the match window, not yet paid by another transaction, for the same amount
 * (within 1%). Ambiguity means no match; the webhook (which names the transaction) settles it.
 */
export function matchLinqOrder(a: Pick<StellarArrival, 'amount' | 'at'>, open: Pick<LinqOrderRecord, 'id' | 'amountUsdc' | 'createdAt' | 'txHash'>[]) {
  const at = a.at?.getTime() ?? Date.now();
  const fits = open.filter((o) => {
    if (o.txHash) return false;
    const created = o.createdAt.getTime();
    if (created > at || at - created > LINQ_MATCH_WINDOW_MS) return false;
    const diff = a.amount > o.amountUsdc ? a.amount - o.amountUsdc : o.amountUsdc - a.amount;
    return diff * 100n <= o.amountUsdc;
  });
  return fits.length === 1 ? fits[0] : null;
}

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
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(LinqOrderRecord) private readonly linqOrders: Repository<LinqOrderRecord>,
    private readonly rubies: RubiesService,
    private readonly linq: LinqService,
    private readonly paystack: PaystackService,
    private readonly solana: SolanaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly data: DataSource,
  ) {}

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
    const bank = mine.find((a) => a.provider === provider);
    const usdc = mine.find((a) => a.provider === 'usdc');
    const stellar = mine.find((a) => a.provider === 'stellar');
    const linq = mine.find((a) => a.provider === 'linq');
    return {
      bank: provider && price
        ? { enabled: true, pricePerCredit: price, account: bank ? { accountNumber: bank.address, bankName: bank.bankName, accountName: bank.accountName } : null }
        : { enabled: false, pricePerCredit: price, account: null },
      usdc: usdcDepositsEnabled() ? { enabled: true, address: usdc?.address ?? null } : { enabled: false, address: null },
      stellar: stellarDepositsEnabled()
        ? { enabled: true, address: stellarDepositAccount(), memo: stellar ? stellar.address.replace(/^memo:/, '') : null }
        : { enabled: false, address: null, memo: null },
      // Naira by bank transfer, delivered to us as USDC on Stellar by Linq. 1 USDC = 1 credit.
      naira: linqEnabled() ? { enabled: true, registered: Boolean(linq), verified: Boolean(linq?.verifiedAt), min: nairaMin(), max: nairaMax() } : { enabled: false, registered: false, verified: false, min: nairaMin(), max: nairaMax() },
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
    if (!account) {
      this.log.warn(`Paystack transfer ${reference} for customer ${code ?? 'none'} matches no member`);
      return;
    }
    const kobo = BigInt(tx.amount);
    const price = await this.ngnBuyPrice();
    if (!price || kobo <= 0n) {
      this.log.error(`Paystack deposit ${reference} of ${kobo} kobo for ${account.userId} has no buy price set. Credit it by hand.`);
      return;
    }
    const a = tx.authorization ?? {};
    const sender = [a.sender_name, a.sender_bank, a.sender_bank_account_number && `••••${a.sender_bank_account_number.slice(-4)}`].filter(Boolean).join(', ').slice(0, 160) || null;
    await this.credit(account.userId, 'paystack', reference, kobo, (kobo * USDC) / BigInt(Math.round(price * 100)), price.toFixed(2), sender);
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
    if (!price) {
      // Money arrived but there's no price to turn it into credits. Never guess: flag it for an admin.
      this.log.error(`Rubies deposit ${sessionId} of ${kobo} kobo for ${account.userId} has no buy price set. Credit it by hand.`);
      return { ok: true };
    }
    const koboPerCredit = BigInt(Math.round(price * 100));
    const credits = (kobo * USDC) / koboPerCredit;
    const sender = [cb.originatorname, cb.bankname, cb.originatoraccountnumber && `••••${cb.originatoraccountnumber.slice(-4)}`].filter(Boolean).join(', ').slice(0, 160) || null;
    await this.credit(account.userId, 'rubies', sessionId, kobo, credits, price.toFixed(2), sender);
    return { ok: true };
  }

  // ---------- USDC, to a derived deposit address ----------

  async usdcAddress(userId: string) {
    if (!usdcDepositsEnabled()) throw unavailable('USDC deposits are being set up. Please try again later.');
    const have = await this.accounts.findOneBy({ userId, provider: 'usdc' });
    if (have) return { address: have.address };
    await this.eligible(userId);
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
    const have = await this.accounts.findOneBy({ userId, provider: 'stellar' });
    if (have) return { address: account, memo: have.address.replace(/^memo:/, '') };
    await this.eligible(userId);
    const [{ n }] = (await this.data.query(`SELECT nextval('stellar_memo_seq')::bigint AS n`)) as { n: string }[];
    await this.accounts.createQueryBuilder().insert().into(DepositAccount).values({ userId, provider: 'stellar', address: memoKey(String(n)) }).orIgnore().execute();
    const saved = await this.accounts.findOneByOrFail({ userId, provider: 'stellar' });
    return { address: account, memo: saved.address.replace(/^memo:/, '') };
  }

  private stellarBusy = false;
  private unmatched = new Set<string>();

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
    const arrivals = stellarArrivals(records, account);
    if (!arrivals.length) return;
    const memos = [...new Set(arrivals.map((a) => a.memo).filter((m): m is string => !!m))];
    const owners = memos.length ? await this.accounts.find({ where: memos.map((m) => ({ provider: 'stellar' as const, address: memoKey(m) })) }) : [];
    for (const a of arrivals) {
      const owner = a.memo ? owners.find((o) => o.address === memoKey(a.memo!)) : undefined;
      if (!owner && !a.memo && linqEnabled() && (await this.claimForLinq(a))) continue;
      if (!owner) {
        // No memo, or one that isn't anyone's: the money is in the treasury; support refunds it by hand.
        if (!this.unmatched.has(a.id)) {
          this.unmatched.add(a.id);
          this.log.warn(`Stellar deposit ${a.id} of ${toUsd(a.amount)} USDC from ${a.from ?? 'unknown'} has ${a.memo ? `unknown memo ${a.memo}` : 'no memo'}; refund it manually.`);
        }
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

  // ---------- naira through Linq: bank transfer in, USDC on Stellar to the deposit account ----------

  private linqStuck = new Set<string>();

  private requireLinq() {
    if (!linqEnabled()) throw unavailable('Paying with naira is being set up. Please try again later.');
    return stellarDepositAccount()!;
  }

  /** Registers this member with Linq (once). Name and email come from their profile; phone from them. */
  async nairaCustomer(userId: string, phoneRaw: string) {
    this.requireLinq();
    const user = await this.eligible(userId);
    const phone = nigerianPhone(phoneRaw);
    if (!phone) throw new AppError('invalid_phone', 'Enter a Nigerian mobile number, like 08031234567.');
    if (!user.email) throw new AppError('email_required', 'Add an email to your account first.');
    const have = await this.accounts.findOneBy({ userId, provider: 'linq' });
    const [first, ...rest] = user.name.trim().split(/\s+/);
    const c = await this.linq.provisionCustomer({ customerRef: have?.address ?? linqCustomerRef(userId), firstName: first, lastName: rest.join(' ') || first, email: user.email, phone });
    if (!have) {
      await this.accounts.createQueryBuilder().insert().into(DepositAccount).values({ userId, provider: 'linq', address: c.customerRef, verifiedAt: c.verified ? new Date() : null }).orIgnore().execute();
    } else if (have.address !== c.customerRef || (c.verified && !have.verifiedAt)) {
      // Linq named the reference this person's identity is bound to: that one is the real one from now on.
      await this.accounts.update({ id: have.id }, { address: c.customerRef, ...(c.verified && !have.verifiedAt ? { verifiedAt: new Date() } : {}) });
    }
    return { registered: true, verified: c.verified };
  }

  /** NIN check, once per person ever. The NIN goes to Linq and nowhere else: not stored, not logged. */
  async nairaKyc(userId: string, nin: string) {
    this.requireLinq();
    const account = await this.accounts.findOneBy({ userId, provider: 'linq' });
    if (!account) throw new AppError('naira_not_registered', 'Add your phone number first.', HttpStatus.CONFLICT);
    if (account.verifiedAt) return { verified: true };
    const r = await this.linq.submitKyc(account.address, (nin ?? '').replace(/\D/g, ''));
    if (r.verified) await this.accounts.update({ id: account.id }, { verifiedAt: new Date() });
    return { verified: r.verified };
  }

  /** Naira per USDC (= per credit) right now. Shown before ordering; the order locks its own. */
  async nairaQuote() {
    this.requireLinq();
    return { ngnPerCredit: await this.linq.rate(), min: nairaMin(), max: nairaMax() };
  }

  private nairaView(o: LinqOrderRecord) {
    return {
      id: o.orderId,
      accountNumber: o.accountNumber,
      bankName: o.bankName,
      accountName: o.accountName,
      amountNgn: Number(o.amountNgn),
      fee: Number(o.fee),
      credits: toUsd(o.amountUsdc),
      rate: Number(o.rate),
      expiresAt: o.expiresAt.toISOString(),
      state: o.state,
    };
  }

  /** A new order: the account to pay into, the naira to send, and until when. One open order at a time. */
  async nairaOrder(userId: string, credits: number) {
    const account = this.requireLinq();
    await this.eligible(userId);
    const linq = await this.accounts.findOneBy({ userId, provider: 'linq' });
    if (!linq?.verifiedAt) throw new AppError('naira_kyc_required', 'Verify your NIN first.', HttpStatus.FORBIDDEN);
    if (!Number.isInteger(credits) || credits < nairaMin() || credits > nairaMax()) {
      throw new AppError('invalid_amount', `Choose between ${nairaMin()} and ${nairaMax()} credits.`);
    }
    const open = await this.linqOrders.findOne({ where: { userId, state: 'open', expiresAt: MoreThan(new Date()) }, order: { createdAt: 'DESC' } });
    if (open) throw new AppError('naira_order_open', 'You already have an order waiting for payment. Pay it, or start over.', HttpStatus.CONFLICT, { order: this.nairaView(open) });
    const rate = await this.linq.rate();
    const o = await this.linq.createOrder({ customerRef: linq.address, amountUsdc: credits, walletAddress: account, rate });
    const expires = new Date(o.expiresAt);
    const saved = await this.linqOrders.save(
      this.linqOrders.create({
        userId,
        orderId: o.orderId,
        customerRef: o.customerRef || linq.address,
        amountUsdc: BigInt(Math.round((o.amountStableCoin || credits) * 1_000_000)),
        amountNgn: Number(o.amountNgn).toFixed(2),
        rate: rate.toFixed(2),
        fee: Number(o.fee || 0).toFixed(2),
        accountNumber: String(o.accountNumber).slice(0, 20),
        bankName: String(o.bankName ?? '').slice(0, 80),
        accountName: String(o.accountName ?? '').slice(0, 120),
        expiresAt: Number.isNaN(expires.getTime()) ? new Date(Date.now() + 30 * 60_000) : expires,
        state: 'open',
        providerStatus: o.status?.slice(0, 60) ?? null,
      }),
    );
    return this.nairaView(saved);
  }

  /** The order this member is in the middle of (still payable, or paid and on its way), if any. */
  async nairaActive(userId: string) {
    const o = await this.linqOrders.findOne({ where: [{ userId, state: 'open', expiresAt: MoreThan(new Date()) }, { userId, state: 'paid' }], order: { createdAt: 'DESC' } });
    return { order: o ? this.nairaView(o) : null };
  }

  /** One order, refreshed from Linq. Both the member and the order id must match. */
  async nairaStatus(userId: string, orderId: string) {
    const o = await this.linqOrders.findOneBy({ userId, orderId });
    if (!o) throw notFound('order');
    if (o.state === 'open' || o.state === 'paid') await this.refreshLinq(o);
    return this.nairaView((await this.linqOrders.findOneBy({ id: o.id }))!);
  }

  /** "Start over": stops showing an unpaid order. If it's paid anyway, it's still credited. */
  async nairaAbandon(userId: string, orderId: string) {
    await this.linqOrders.update({ userId, orderId, state: 'open' }, { state: 'abandoned' });
    return { ok: true };
  }

  /** Linq's word on an order, then crediting if the USDC has landed. Never throws. */
  private async refreshLinq(o: LinqOrderRecord) {
    try {
      const s = await this.linq.orderStatus(o.customerRef, o.orderId);
      const outcome = linqOutcome(s?.status);
      const state = o.state === 'credited' ? 'credited' : outcome === 'paid' ? 'paid' : outcome === 'failed' && o.state !== 'paid' ? 'failed' : o.state;
      await this.linqOrders.update({ id: o.id, state: Not('credited') }, { providerStatus: s?.status?.slice(0, 60) ?? o.providerStatus, state });
      if (state === 'paid') {
        if (o.txHash) await this.settleLinq(o.id, o.txHash);
        else if (!this.stellarBusy) await this.scanStellar(stellarDepositAccount()!);
      }
    } catch (e) {
      this.log.warn(`Linq order ${o.orderId}: ${errMsg(e)}`);
    }
  }

  /**
   * Linq webhook. Verified over the raw bytes, acknowledged fast (Linq gives up at 10s), and never
   * trusted for amounts: what gets credited is what Horizon shows arrived in the named transaction.
   */
  async linqWebhook(raw: Buffer | undefined, signature: string | undefined) {
    if (!validLinqSignature(raw, signature, process.env.LINQ_WEBHOOK_SECRET ?? '')) throw new AppError('unauthorized', 'Not allowed.', HttpStatus.UNAUTHORIZED);
    const event = parseLinqEvent(raw!);
    if (event) void this.onLinqEvent(event).catch((e) => this.log.error(`Linq webhook ${event.orderId}: ${errMsg(e)}`));
    return { ok: true };
  }

  private async onLinqEvent(e: LinqWebhookEvent) {
    const o = await this.linqOrders.findOneBy({ orderId: e.orderId });
    // Not one of our onramp orders: nothing here creates a row for an order we never placed.
    if (!o || o.state === 'credited') return;
    if (e.event === 'order.failed') {
      if (o.state !== 'paid') await this.linqOrders.update({ id: o.id, state: Not('credited') }, { state: 'failed', providerStatus: (e.status ?? 'failed').slice(0, 60) });
      return;
    }
    if (e.event === 'order.completed') {
      await this.linqOrders.update({ id: o.id, state: Not('credited') }, { state: 'paid', providerStatus: (e.status ?? 'completed').slice(0, 60) });
      if (e.txHash && /^[0-9a-f]{64}$/i.test(e.txHash)) await this.settleLinq(o.id, e.txHash.toLowerCase());
      else if (!this.stellarBusy) await this.scanStellar(stellarDepositAccount()!);
    }
  }

  /**
   * Credits a Linq order with the USDC that `txHash` brought to the deposit account, once. The
   * transaction is bound to the order first (a unique index), so one payment can't pay two orders.
   */
  private async settleLinq(orderRowId: string, txHash: string, known?: StellarArrival[]) {
    const account = stellarDepositAccount();
    if (!account) return false;
    let arrivals = known;
    if (!arrivals) {
      const res = await fetch(`${horizonUrl()}/transactions/${txHash}/payments?limit=200&join=transactions`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        this.log.warn(`Linq settle: Horizon ${res.status} for ${txHash}`);
        return false;
      }
      const body = (await res.json()) as { _embedded?: { records?: HorizonPayment[] } };
      arrivals = stellarArrivals(body._embedded?.records ?? [], account);
    }
    if (!arrivals.length) {
      this.log.error(`Linq transaction ${txHash} brought no USDC to ${account}. Check the order by hand.`);
      return false;
    }
    // Anything already credited by memo isn't Linq's to credit again.
    const memoCredited = await this.deposits.findBy({ provider: 'stellar', externalId: In(arrivals.map((a) => a.id)) });
    const amount = arrivals.filter((a) => !memoCredited.some((d) => d.externalId === a.id)).reduce((t, a) => t + a.amount, 0n);
    if (amount <= 0n) return false;
    try {
      const bound = await this.linqOrders
        .createQueryBuilder()
        .update()
        .set({ txHash })
        .where('id = :id AND (tx_hash IS NULL OR tx_hash = :txHash)', { id: orderRowId, txHash })
        .execute();
      if (!bound.affected) {
        this.log.error(`Linq order ${orderRowId} is already bound to another transaction; ${txHash} needs a manual check.`);
        return false;
      }
    } catch {
      this.log.error(`Stellar transaction ${txHash} already paid another Linq order. Check order ${orderRowId} by hand.`);
      return false;
    }
    const o = await this.linqOrders.findOneByOrFail({ id: orderRowId });
    const sender = `Bank transfer ₦${Number(o.amountNgn).toLocaleString('en')} via Linq`;
    const fresh = await this.credit(o.userId, 'linq', o.orderId, amount, amount, o.rate, sender);
    await this.linqOrders.update({ id: o.id }, { state: 'credited', creditedAt: o.creditedAt ?? new Date() });
    if (fresh) this.log.log(`Linq order ${o.orderId}: ${toUsd(amount)} USDC credited to ${o.userId}`);
    return fresh;
  }

  /** The scanner found a memo-less USDC payment: is it a Linq delivery? True if it was handled here. */
  private async claimForLinq(a: StellarArrival) {
    if (a.txHash) {
      const bound = await this.linqOrders.findOneBy({ txHash: a.txHash });
      if (bound) {
        if (bound.state !== 'credited') await this.settleLinq(bound.id, a.txHash, [a]);
        return true;
      }
    }
    const senders = (process.env.LINQ_STELLAR_SENDERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (senders.length && (!a.from || !senders.includes(a.from))) return false;
    if (!a.txHash) return false;
    const open = await this.linqOrders.find({ where: { state: In(['open', 'paid', 'abandoned']), txHash: IsNull(), createdAt: MoreThan(new Date(Date.now() - LINQ_MATCH_WINDOW_MS - 3600_000)) } });
    const match = matchLinqOrder(a, open);
    if (!match) return false;
    return this.settleLinq(match.id, a.txHash, [a]);
  }

  /** Keeps open Linq orders' status fresh and catches deliveries the webhook missed. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async pollLinq() {
    if (!linqEnabled() || process.env.SCHEDULED_JOBS === 'false') return;
    const due = await this.linqOrders.find({ where: { state: In(['open', 'paid']), createdAt: MoreThan(new Date(Date.now() - LINQ_MATCH_WINDOW_MS)) }, order: { createdAt: 'ASC' }, take: 25 });
    for (const o of due) {
      // Unpaid and long past its window: nothing more will come.
      if (o.state === 'open' && o.expiresAt.getTime() < Date.now() - 2 * 3600_000) {
        await this.linqOrders.update({ id: o.id, state: 'open' }, { state: 'failed', providerStatus: 'expired' });
        continue;
      }
      await this.refreshLinq(o);
    }
    const stuck = await this.linqOrders.find({ where: { state: 'paid', createdAt: LessThan(new Date(Date.now() - 60 * 60_000)) }, take: 10 });
    for (const o of stuck) {
      if (this.linqStuck.has(o.id)) continue;
      this.linqStuck.add(o.id);
      this.log.error(`Linq order ${o.orderId} for ${o.userId} is paid but no USDC has been matched to it. Check it by hand.`);
    }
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
    const what = provider === 'usdc' || provider === 'stellar' || provider === 'linq' ? `${toUsd(amountMinor).toFixed(2)} USDC` : `₦${(Number(amountMinor) / 100).toLocaleString('en', { minimumFractionDigits: 2 })}`;
    await this.notifications.notify(userId, {
      kind: 'reward',
      title: `$${toUsd(credits).toFixed(2)} in credits added`,
      body: `We received ${what}. Your bought credits are ready to stake in bought-credit challenges, and you can withdraw them.`,
      href: '/wallet',
      dedupeKey: `deposit:${provider}:${externalId}`,
    });
    return true;
  }
}
