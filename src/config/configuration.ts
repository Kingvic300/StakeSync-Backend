export default () => ({
  port: parseInt(process.env.PORT ?? '3000', 10),
  database: {
    url: process.env.DATABASE_URL,
  },
  solana: {
    cluster: process.env.SOLANA_CLUSTER ?? 'mainnet-beta',
    rpcUrl: process.env.SOLANA_RPC_URL,
    wsUrl: process.env.SOLANA_WS_URL,
    programId: process.env.STAKE_SYNC_PROGRAM_ID,
    usdcMint: process.env.USDC_MINT,
    treasury: process.env.TREASURY_WALLET,
    verifierKeypairPath: process.env.VERIFIER_KEYPAIR_PATH,
    crankKeypairPath: process.env.CRANK_KEYPAIR_PATH,
  },
});
