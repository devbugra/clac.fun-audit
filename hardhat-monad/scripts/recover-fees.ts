// Recover accrued trade fees (pendingFees) from every token of a factory back
// to the connected wallet by calling withdrawFees() on each.
//
// IMPORTANT: This ONLY recovers the `pendingFees` bucket (protocol/creator fees
// from past trades), which withdrawFees() exposes with no death-clock guard.
// It does NOT and CANNOT recover the bonding-curve `poolBalance` — those funds
// only exit via sell() (blocked once expired) or claim() after death-finalize
// (blocked when the randomness provider reverts). On the current immutable
// clones that pool is unrecoverable.
//
// The connected wallet (PRIVATE_KEY in .env) must be the address that holds the
// pendingFees — i.e. the token's creator/treasury — or there is nothing to pull.
//
// Usage:
//   FACTORY=0x... pnpm recover:fees --network monadTestnet
//   (FACTORY defaults to the r4 testnet factory below.)

import hre from "hardhat";
import { formatEther } from "viem";

const DEFAULT_FACTORY = "0x81435c2939FA482aD1B74CB989C01BC9DBB1Fd87"; // r4 testnet

async function main() {
  const factoryAddr = (process.env.FACTORY ?? DEFAULT_FACTORY).trim() as `0x${string}`;

  const publicClient = await hre.viem.getPublicClient();
  const [wallet] = await hre.viem.getWalletClients();
  const me = wallet.account.address;
  console.log(`Wallet:  ${me}`);
  console.log(`Factory: ${factoryAddr}\n`);

  const factory = await hre.viem.getContractAt("ClacFactoryV2", factoryAddr);
  const tokens = (await factory.read.getAllTokens()) as `0x${string}`[];
  console.log(`Scanning ${tokens.length} tokens for withdrawable fees…\n`);

  let recovered = 0n;
  let skipped = 0;

  for (const addr of tokens) {
    const token = await hre.viem.getContractAt("ClacTokenImpl", addr);
    let symbol = addr;
    try {
      symbol = (await token.read.symbol()) as string;
    } catch {
      /* keep address as label */
    }

    let pending = 0n;
    try {
      pending = (await token.read.pendingFees([me])) as bigint;
    } catch (e) {
      console.log(`  ${symbol}: pendingFees read failed — skipping`);
      skipped++;
      continue;
    }

    if (pending === 0n) {
      console.log(`  ${symbol}: nothing to withdraw`);
      continue;
    }

    try {
      const hash = await token.write.withdrawFees();
      await publicClient.waitForTransactionReceipt({ hash });
      recovered += pending;
      console.log(`  ${symbol}: withdrew ${formatEther(pending)} MON  (tx ${hash})`);
    } catch (e: any) {
      console.log(`  ${symbol}: withdrawFees() reverted — ${e.shortMessage ?? e.message}`);
      skipped++;
    }
  }

  console.log(`\n✓ Recovered ${formatEther(recovered)} MON to ${me}`);
  if (skipped > 0) console.log(`  ${skipped} token(s) skipped/failed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
