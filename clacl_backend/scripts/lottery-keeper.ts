/**
 * Lottery keeper
 * ──────────────
 * The death/lottery flow is two-step on-chain:
 *   requestDeath()  → provider delivers seed (LotterySeedReceived)
 *                   → SOMEONE must call finalizeLottery() to draw winners + open claims
 *
 * Claims stay closed until finalizeLottery() runs, so we run a keeper that:
 *   1. finalizeLottery() as soon as the seed is ready (lotterySeedReady == true)
 *   2. forceFinalize()   if the seed never arrives within DEATH_RANDOMNESS_TIMEOUT (1h)
 *      so funds can never stay locked behind a stuck randomness provider.
 *
 * Optionally also TRIGGERS deaths (requestDeath) for expired tokens. On Monad
 * mainnet the Pyth Entropy fee is ~0.77 MON per death and the on-chain trigger
 * bonus is only 0.1 MON, so triggering is a net cost — nobody is incentivised to
 * do it. With KEEPER_TRIGGER_DEATHS=true the platform absorbs that cost (recovered
 * via the 3% death tax + trade fees that accrue to the treasury). Off by default.
 *
 * Run:  MONAD_NETWORK=mainnet KEEPER_PRIVATE_KEY=0x... ts-node scripts/lottery-keeper.ts
 * Env:  KEEPER_PRIVATE_KEY (required, funded), KEEPER_POLL_MS (default 30000),
 *       KEEPER_TRIGGER_DEATHS (default false), DATABASE_URL, MONAD_* (as backend).
 *
 * Health/alerting:
 *   An HTTP server exposes GET /health (and /healthz). It returns 200 while the
 *   keeper is healthy and 503 when the last tick failed, the loop went stale, or
 *   the signer balance is below KEEPER_MIN_BALANCE_MON. Point an uptime monitor /
 *   k8s liveness probe at it so you get paged the moment the keeper stops working.
 *   Env:  KEEPER_HEALTH_PORT (default 8787), KEEPER_MIN_BALANCE_MON (default 1),
 *         KEEPER_MAX_STALENESS_MS (default max(POLL_MS*4, 120000)).
 */
import { ethers } from 'ethers';
import { PrismaClient } from '@prisma/client';
import { createServer } from 'http';
import { activeConfig } from '../src/config/monad.config';
import { CLAC_TOKEN_V2_ABI } from '../src/blockchain-v2/contract-v2.abi';

const POLL_MS = Number(process.env.KEEPER_POLL_MS ?? 30_000);
const TIMEOUT_SECONDS = 3600; // must match DEATH_RANDOMNESS_TIMEOUT in ClacTokenImpl
const TRIGGER_DEATHS = (process.env.KEEPER_TRIGGER_DEATHS ?? 'false').toLowerCase() === 'true';
const ZERO = '0x0000000000000000000000000000000000000000';

const HEALTH_PORT = Number(process.env.KEEPER_HEALTH_PORT ?? 8787);
const MIN_BALANCE_WEI = ethers.parseEther(process.env.KEEPER_MIN_BALANCE_MON ?? '1');
const MAX_STALENESS_MS = Number(
  process.env.KEEPER_MAX_STALENESS_MS ?? Math.max(POLL_MS * 4, 120_000),
);

const prisma = new PrismaClient();

// ── liveness/health state, updated every tick ──────────────────────────────
const health = {
  startedAt: Date.now(),
  signer: '' as string,
  lastTickAt: 0, // ms epoch of the last COMPLETED tick (ok or not)
  lastOkTickAt: 0, // ms epoch of the last tick that finished without throwing
  lastError: null as string | null,
  ticks: 0,
  actions: 0, // finalize / forceFinalize / requestDeath txs sent
  balanceWei: null as bigint | null,
  balanceLow: false,
};

/** True when the loop is running, recent, and the signer can still pay for a death. */
function isHealthy(): boolean {
  const fresh = Date.now() - health.lastTickAt <= MAX_STALENESS_MS;
  const ranOnce = health.lastTickAt > 0;
  return ranOnce && fresh && !health.lastError && !health.balanceLow;
}

function startHealthServer() {
  const server = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0];
    if (url === '/health' || url === '/healthz' || url === '/') {
      const ok = isHealthy();
      const body = JSON.stringify(
        {
          ok,
          signer: health.signer,
          rpc: activeConfig.rpcUrl,
          uptimeSec: Math.floor((Date.now() - health.startedAt) / 1000),
          lastTickAgoMs: health.lastTickAt ? Date.now() - health.lastTickAt : null,
          lastOkTickAgoMs: health.lastOkTickAt ? Date.now() - health.lastOkTickAt : null,
          ticks: health.ticks,
          actions: health.actions,
          balanceMON: health.balanceWei != null ? ethers.formatEther(health.balanceWei) : null,
          balanceLow: health.balanceLow,
          lastError: health.lastError,
        },
        null,
        2,
      );
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  server.on('error', (err) => {
    // A broken health port must not take the keeper down — just warn loudly.
    console.error(`[keeper] health server error: ${(err as Error).message}`);
  });
  server.listen(HEALTH_PORT, () => {
    console.log(`[keeper] health endpoint on :${HEALTH_PORT}/health`);
  });
  return server;
}

async function main() {
  const pk = process.env.KEEPER_PRIVATE_KEY?.trim();
  if (!pk) throw new Error('KEEPER_PRIVATE_KEY is required');

  const provider = new ethers.JsonRpcProvider(activeConfig.rpcUrl);
  const wallet = new ethers.Wallet(pk.startsWith('0x') ? pk : `0x${pk}`, provider);
  health.signer = wallet.address;
  console.log(
    `[keeper] up. signer=${wallet.address} rpc=${activeConfig.rpcUrl} poll=${POLL_MS}ms triggerDeaths=${TRIGGER_DEATHS}`,
  );

  startHealthServer();

  // simple in-process guard so we don't re-send a tx we already broadcast
  const inFlight = new Set<string>();

  // Refresh signer balance and flag when it's too low to pay for a death (~0.77 MON
  // Pyth fee + gas). A low balance silently breaks death triggering, so surface it.
  async function refreshBalance() {
    try {
      const bal = await provider.getBalance(wallet.address);
      health.balanceWei = bal;
      const low = bal < MIN_BALANCE_WEI;
      if (low && !health.balanceLow) {
        console.error(
          `[keeper] LOW BALANCE: ${ethers.formatEther(bal)} MON < ${ethers.formatEther(MIN_BALANCE_WEI)} MON. Top up the keeper wallet.`,
        );
      }
      health.balanceLow = low;
    } catch (err: any) {
      console.error(`[keeper] balance check failed: ${err?.message ?? err}`);
    }
  }

  // Optionally trigger deaths for expired-but-unrequested tokens. Costs ~0.77 MON
  // (Pyth fee) each, so it's opt-in and the keeper wallet must stay funded.
  async function triggerExpiredDeaths(now: number) {
    const expired = await prisma.tokenV2.findMany({
      where: { deathRequested: false, deathFinalized: false, deathTime: { lte: now } },
      select: { address: true },
    });
    for (const t of expired) {
      const addr = t.address;
      if (inFlight.has(addr)) continue;
      const token = new ethers.Contract(addr, CLAC_TOKEN_V2_ABI, wallet);
      try {
        if (await token.deathRequested()) continue; // DB lag
        const fee: bigint = await token.getRandomnessFee();
        inFlight.add(addr);
        console.log(`[keeper] requestDeath ${addr} (fee ${ethers.formatEther(fee)} MON)`);
        const tx = await token.requestDeath({ value: fee });
        await tx.wait();
        health.actions += 1;
        console.log(`[keeper] death requested ${addr} (${tx.hash})`);
      } catch (err: any) {
        console.error(`[keeper] requestDeath ${addr}: ${err?.shortMessage ?? err?.message ?? err}`);
      } finally {
        inFlight.delete(addr);
      }
    }
  }

  async function tick() {
    const now = Math.floor(Date.now() / 1000);
    if (TRIGGER_DEATHS) await triggerExpiredDeaths(now);

    // Candidates: death requested on-chain but not yet finalized (per the indexer DB).
    const candidates = await prisma.tokenV2.findMany({
      where: { deathRequested: true, deathFinalized: false },
      select: { address: true, deathRequestedAt: true },
    });
    if (candidates.length === 0) return;

    for (const t of candidates) {
      const addr = t.address;
      if (inFlight.has(addr)) continue;
      const token = new ethers.Contract(addr, CLAC_TOKEN_V2_ABI, wallet);

      try {
        // Re-check on-chain (DB may lag the chain).
        const [finalized, seedReady] = await Promise.all([
          token.deathFinalized() as Promise<boolean>,
          token.lotterySeedReady() as Promise<boolean>,
        ]);
        if (finalized) continue;

        if (seedReady) {
          inFlight.add(addr);
          console.log(`[keeper] finalizeLottery ${addr}`);
          const tx = await token.finalizeLottery();
          await tx.wait();
          health.actions += 1;
          console.log(`[keeper] finalized ${addr} (${tx.hash})`);
          inFlight.delete(addr);
          continue;
        }

        // Seed never arrived → after the timeout, force a lottery-less finalize.
        const requestedAt =
          t.deathRequestedAt ?? Number(await token.deathRequestedAt());
        if (requestedAt > 0 && now >= requestedAt + TIMEOUT_SECONDS) {
          inFlight.add(addr);
          console.log(`[keeper] forceFinalize (stuck seed) ${addr}`);
          const tx = await token.forceFinalize();
          await tx.wait();
          health.actions += 1;
          console.log(`[keeper] force-finalized ${addr} (${tx.hash})`);
          inFlight.delete(addr);
        }
      } catch (err: any) {
        inFlight.delete(addr);
        console.error(`[keeper] ${addr}: ${err?.shortMessage ?? err?.message ?? err}`);
      }
    }
  }

  let stopping = false;
  const stop = (sig: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`[keeper] ${sig} received, shutting down…`);
    void prisma.$disconnect().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  // run forever
  for (;;) {
    try {
      await refreshBalance();
      await tick();
      health.lastOkTickAt = Date.now();
      health.lastError = null;
    } catch (err: any) {
      health.lastError = err?.message ?? String(err);
      console.error(`[keeper] tick error: ${health.lastError}`);
    } finally {
      health.lastTickAt = Date.now();
      health.ticks += 1;
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
