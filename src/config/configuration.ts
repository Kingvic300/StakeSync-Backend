const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

// An empty value in .env (e.g. `JWT_SECRET=`) counts as unset, so these defaults apply in development.
export default () => ({
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '3000', 10),
  appUrl: process.env.APP_URL || 'http://localhost:5173',
  adminUrl: process.env.ADMIN_URL || 'http://localhost:5174',
  apiUrl: process.env.API_URL || 'http://localhost:3000',
  corsOrigins: list(process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:5174'),
  database: {
    url: process.env.DATABASE_URL,
    sync: process.env.DB_SYNC === 'true',
  },
  security: {
    /** Hops of trusted proxies in front of the API (1 behind one load balancer). 0 when exposed directly. */
    trustProxy: num(process.env.TRUST_PROXY, 0),
    /** Header holding the visitor's IP, e.g. cf-connecting-ip behind Cloudflare. */
    clientIpHeader: process.env.CLIENT_IP_HEADER || undefined,
    /** Admins must use an authenticator app. Defaults to on in production. */
    adminRequire2fa: process.env.ADMIN_REQUIRE_2FA ? process.env.ADMIN_REQUIRE_2FA === 'true' : process.env.NODE_ENV === 'production',
    /** Optional: only these IPs (or prefixes ending in '.') can use admin endpoints. */
    adminIpAllowlist: list(process.env.ADMIN_IP_ALLOWLIST),
    maxLoginAttempts: num(process.env.MAX_LOGIN_ATTEMPTS, 8),
    lockMinutes: num(process.env.LOGIN_LOCK_MINUTES, 15),
    /**
     * Lockouts in a row (password guessing) before the account is suspended until its owner resets the
     * password. Each lockout doubles the last (LOGIN_LOCK_MINUTES, then x2, x4...).
     */
    maxLockouts: num(process.env.MAX_LOGIN_LOCKOUTS, 5),
    /** Days an address stays blocked after probing for secrets (/.env, /.git...) or scanning. 0 blocks for good. */
    probeBlockDays: num(process.env.PROBE_BLOCK_DAYS, 30),
    /** Addresses never blocked automatically (exact IPs, or prefixes ending in '.' or ':'). */
    ipAllowlist: list(process.env.IP_ALLOWLIST),
  },
  redis: {
    /**
     * Shared cache for small, frequently read data (rediss://... for TLS, as on Upstash). Unset:
     * each server caches in its own memory only.
     */
    url: process.env.REDIS_URL || undefined,
    /** Largest value stored in Redis; bigger ones stay in each server's memory. */
    maxItemBytes: num(process.env.REDIS_MAX_ITEM_BYTES, 64 * 1024),
    /** Bytes to and from Redis per day, all servers together. Upstash free: 10 GB a month, so ~300 MB a day. */
    dailyBytes: num(process.env.REDIS_DAILY_BYTES, 300 * 1024 * 1024),
    /** Stop writing new entries above this much stored. Upstash free: 250 MB. */
    maxStoredBytes: num(process.env.REDIS_MAX_STORED_BYTES, 200 * 1024 * 1024),
  },
  logs: {
    /** Days to keep each level in the server log. */
    /** Requests, app messages and errors are deleted after this many days. Security events are kept. */
    keepDays: num(process.env.LOG_KEEP_DAYS, 30),
  },
  auth: {
    jwtSecret: process.env.JWT_SECRET || 'dev-only-change-me',
    accessTtlSecs: num(process.env.ACCESS_TTL_SECS, 15 * 60),
    refreshTtlDays: num(process.env.REFRESH_TTL_DAYS, 30),
    /** Admin sign-ins last this long after the last use (each refresh extends it). */
    adminSessionDays: num(process.env.ADMIN_SESSION_DAYS, 30),
  },
  /** EC P-256 private key (PEM) for embedded-wallet sign-in tokens; see docs/embedded-wallets.md. */
  walletAuth: { privateKey: process.env.WALLET_AUTH_PRIVATE_KEY },
  /** 32-byte key, base64. Encrypts OAuth tokens and admin TOTP secrets at rest. */
  encryptionKey: process.env.ENCRYPTION_KEY,
  oauth: {
    google: { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET },
    github: { clientId: process.env.GITHUB_CLIENT_ID, clientSecret: process.env.GITHUB_CLIENT_SECRET },
    wakatime: { clientId: process.env.WAKATIME_CLIENT_ID, clientSecret: process.env.WAKATIME_CLIENT_SECRET },
  },
  /** Which chain this API's escrow runs on. One API per chain, like devnet and mainnet. */
  /** Escrow chain. Stake-Sync runs on Stellar; the Solana escrow is no longer used. */
  chain: 'stellar' as 'solana' | 'stellar',
  stellar: {
    network: process.env.STELLAR_NETWORK === 'testnet' ? 'testnet' : 'mainnet',
    passphrase: process.env.STELLAR_NETWORK === 'testnet' ? 'Test SDF Network ; September 2015' : 'Public Global Stellar Network ; September 2015',
    rpcUrl: process.env.STELLAR_RPC_URL || (process.env.STELLAR_NETWORK === 'testnet' ? 'https://soroban-testnet.stellar.org' : 'https://mainnet.sorobanrpc.com'),
    /** Stake-Sync escrow contract (StakeSync-SmartContract/stellar). */
    contractId: process.env.STELLAR_CONTRACT_ID || 'CDQL7OSOOU3AEWAZS2B5GFBNY5B3FUIXB3UXV2VR6V75QJ76TJHQVPTO',
    /** Circle USDC's Stellar Asset Contract. */
    usdcSac: process.env.STELLAR_USDC_SAC || 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
    /** Pays every network fee and creates escrows. Keep XLM in it. */
    platformSecret: process.env.STELLAR_PLATFORM_SECRET,
    verifierSecret: process.env.STELLAR_VERIFIER_SECRET,
    /** Admin multisig account that receives fees. Must match the contract's treasury. */
    treasury: process.env.STELLAR_TREASURY || 'GCBTZNFG23ZGMFRFQFAS3ZZD4C4767GFBHZG7XBAR3OE5PZOECED2YGX',
    /** Bid per transaction, in stroops. The default 100 is often too low on mainnet. */
    inclusionFee: num(process.env.STELLAR_INCLUSION_FEE, 1_000),
    /** Most the platform pays to send one wallet transaction, in stroops (0.5 XLM; normal ones cost about 0.01). */
    maxFeeStroops: num(process.env.STELLAR_MAX_FEE_STROOPS, 5_000_000),
  },
  solana: {
    cluster: process.env.SOLANA_CLUSTER || 'mainnet-beta',
    rpcUrl: process.env.SOLANA_RPC_URL || (process.env.SOLANA_CLUSTER === 'devnet' ? 'https://api.devnet.solana.com' : 'https://api.mainnet-beta.solana.com'),
    wsUrl: process.env.SOLANA_WS_URL,
    /** Read-only RPC used by the Solana verification adapter (devnet challenges check devnet). */
    devnetRpcUrl: process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
    programId: process.env.STAKE_SYNC_PROGRAM_ID || 'ANKCFRDYu45J199F1teNEeCiRUC7xYRArMtiHRYkvAcV',
    // Circle's USDC for the cluster: real USDC on mainnet, free test USDC (faucet.circle.com) on devnet.
    usdcMint:
      process.env.USDC_MINT ||
      (process.env.SOLANA_CLUSTER === 'devnet' ? '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' : 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'),
    treasury: process.env.TREASURY_WALLET,
    verifierKey: process.env.VERIFIER_SECRET_KEY,
    /** Creates challenges on-chain and pays network fees for users. */
    platformKey: process.env.PLATFORM_SECRET_KEY,
    /** SOL sent to a wallet that can't cover account rent when joining or sponsoring. */
    rentDripLamports: num(process.env.RENT_DRIP_LAMPORTS, 3_000_000),
    rentDripsPerDay: num(process.env.RENT_DRIPS_PER_DAY, 3),
    workersEnabled: process.env.CHAIN_WORKERS !== 'false',
  },
  mail: {
    /** Brevo v3 API key (not an SMTP key). */
    brevoKey: process.env.BREVO_API_KEY,
    from: process.env.MAIL_FROM || 'Stake-Sync <stakesync2@gmail.com>',
  },
  push: {
    vapidPublic: process.env.VAPID_PUBLIC_KEY,
    vapidPrivate: process.env.VAPID_PRIVATE_KEY,
    subject: process.env.VAPID_SUBJECT || 'mailto:stakesync2@gmail.com',
  },
  storage: {
    // Cloudinary as soon as CLOUDINARY_URL is set, unless STORAGE_DRIVER says otherwise.
    driver: (process.env.STORAGE_DRIVER || (process.env.CLOUDINARY_URL ? 'cloudinary' : 'local')) as 'local' | 's3' | 'cloudinary',
    /** cloudinary://API_KEY:API_SECRET@CLOUD_NAME (Cloudinary dashboard > API Keys). */
    cloudinaryUrl: process.env.CLOUDINARY_URL,
    localDir: process.env.STORAGE_LOCAL_DIR || 'uploads',
    publicUrl: process.env.STORAGE_PUBLIC_URL,
    s3: {
      endpoint: process.env.S3_ENDPOINT,
      region: process.env.S3_REGION || 'auto',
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
