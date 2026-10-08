const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export default () => ({
  env: process.env.NODE_ENV ?? 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  appUrl: process.env.APP_URL ?? 'http://localhost:5173',
  adminUrl: process.env.ADMIN_URL ?? 'http://localhost:5174',
  apiUrl: process.env.API_URL ?? 'http://localhost:3000',
  corsOrigins: list(process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174'),
  database: {
    url: process.env.DATABASE_URL,
    sync: process.env.DB_SYNC === 'true',
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET ?? 'dev-only-change-me',
    accessTtlSecs: num(process.env.ACCESS_TTL_SECS, 15 * 60),
    refreshTtlDays: num(process.env.REFRESH_TTL_DAYS, 30),
  },
  /** 32-byte key, base64. Encrypts OAuth tokens, managed wallet keys and TOTP secrets at rest. */
  encryptionKey: process.env.ENCRYPTION_KEY,
  oauth: {
    google: { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET },
    github: { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET },
    wakatime: { clientId: process.env.WAKATIME_CLIENT_ID, clientSecret: process.env.WAKATIME_CLIENT_SECRET },
  },
  solana: {
    cluster: process.env.SOLANA_CLUSTER ?? 'mainnet-beta',
    rpcUrl: process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
    wsUrl: process.env.SOLANA_WS_URL,
    /** Read-only RPC used by the Solana verification adapter (devnet challenges check devnet). */
    devnetRpcUrl: process.env.SOLANA_DEVNET_RPC_URL ?? 'https://api.devnet.solana.com',
    programId: process.env.STAKE_SYNC_PROGRAM_ID ?? 'ANKCFRDYu45J199F1teNEeCiRUC7xYRArMtiHRYkvAcV',
    usdcMint: process.env.USDC_MINT ?? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    treasury: process.env.TREASURY_WALLET,
    verifierKey: process.env.VERIFIER_SECRET_KEY,
    /** Creates challenges on-chain and pays network fees for users. */
    platformKey: process.env.PLATFORM_SECRET_KEY,
    /** Holds USDC float for local-currency deposits and bank cash-outs. */
    liquidityKey: process.env.LIQUIDITY_SECRET_KEY,
    /** SOL sent to a managed wallet so it can pay account rent when joining. */
    rentDripLamports: num(process.env.RENT_DRIP_LAMPORTS, 3_000_000),
    workersEnabled: process.env.CHAIN_WORKERS !== 'false',
  },
  paystack: {
    secretKey: process.env.PAYSTACK_SECRET_KEY,
    /** Spread on local-currency conversions, shown to the user before they pay. */
    feeRate: num(process.env.ONRAMP_FEE_RATE, 0.015),
    dailyWithdrawLimitUsd: num(process.env.DAILY_WITHDRAW_LIMIT_USD, 2_000),
    payoutHoldHours: num(process.env.PAYOUT_HOLD_HOURS, 24),
  },
  mail: {
    resendKey: process.env.RESEND_API_KEY,
    from: process.env.MAIL_FROM ?? 'Stake-Sync <hello@stakesync.app>',
  },
  push: {
    vapidPublic: process.env.VAPID_PUBLIC_KEY,
    vapidPrivate: process.env.VAPID_PRIVATE_KEY,
    subject: process.env.VAPID_SUBJECT ?? 'mailto:hello@stakesync.app',
  },
  storage: {
    driver: (process.env.STORAGE_DRIVER ?? 'local') as 'local' | 's3',
    localDir: process.env.STORAGE_LOCAL_DIR ?? 'uploads',
    publicUrl: process.env.STORAGE_PUBLIC_URL,
    s3: {
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION ?? 'auto',
      bucket: process.env.S3_BUCKET,
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    },
  },
  github: {
    /** Optional app token for public lookups when a user token isn't needed. */
    token: process.env.GITHUB_TOKEN,
  },
  verification: {
    /** How long a check may stay "unavailable" before the period is excused for good. */
    unavailableGraceHours: num(process.env.VERIFY_UNAVAILABLE_GRACE_HOURS, 24),
    intervalMinutes: num(process.env.VERIFY_INTERVAL_MINUTES, 10),
  },
});
