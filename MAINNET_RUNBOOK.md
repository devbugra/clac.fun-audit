# clac.fun — Mainnet Runbook

Status as of 2026-06-08. Monad mainnet is **chainId 143** and **live**.

This is the single source of truth for going to production. Items are split into
**verified facts**, **what the code already does**, **deploy steps**, and **human-only
TODOs that block launch**.

---

## 1. Verified facts (checked against Monad mainnet RPC on 2026-06-08)

| Thing | Value | How verified |
|---|---|---|
| Chain | Monad mainnet, chainId 143 (0x8f), live | `eth_chainId` on `https://rpc.monad.xyz` |
| Block gas limit | **200,000,000** | `eth_getBlockByNumber latest` |
| Pyth Entropy V2 | `0xD458261E832415CFd3BAE5E416FdF3230ce6F134` (deployed, responds to V2 calls) | `getCode` + `getDefaultProvider()` |
| Pyth default provider | `0x52DeaA1c84233F7bb8C8A45baeDE41091c616506` | `entropy.getDefaultProvider()` |
| Entropy fee | **~0.77 MON base** (0.97 MON at 1.5M gas) | `getFeeV2(provider, gasLimit)` |

Consequences:
- `finalizeLottery()` worst case (~9.3M gas at 2000 holders) is ~4.7% of a 200M
  block → **fits comfortably**. No block-limit risk.
- The Pyth fee is a **flat ~0.77 MON** up to ~500k callback gas; only above that does it
  climb. We set `randomnessGas = 200000` (the decoupled callback needs ~82k), which is
  safe and keeps the fee at the base.

### Death-trigger economics (important)
Triggering a death (`requestDeath`) costs the caller ~0.77 MON (Pyth fee) but only
returns a 0.1 MON on-chain trigger bonus → it is a **net cost**, so random users won't
do it. The platform must trigger deaths via the keeper (`KEEPER_TRIGGER_DEATHS=true`),
funded from treasury revenue (3% death tax + 1% protocol fee + 0.5% creator fee).
`mainnet-v2.json` is preset accordingly.

---

## 2. What the code already handles

- **Lottery decoupled**: `fulfillRandomness` only stores the seed (~82k gas, fits any
  callback budget); the draw runs in permissionless `finalizeLottery()`. `forceFinalize()`
  is the lottery-less escape hatch after a 1h timeout.
- **Keeper** (`clacl_backend`, `pnpm keeper`): auto-calls `finalizeLottery` when the seed
  is ready, `forceFinalize` after the timeout, and (opt-in) `requestDeath` for expired tokens.
- **Indexer**: handles `LotterySeedReceived` (→ `lotterySeedReady`) and `UnclaimedSwept`
  (→ `swept`); reorg-safe via `finalityBlocks`; idempotent on `(txHash, logIndex)`.
- **Frontend**: SUMMONING / DRAWING / CLAC'D phases, manual finalize + force-finalize
  fallbacks, real-time via WS, "claim window closed" after sweep.
- **Contract fixes**: claim blocked after sweep; `getClaimable` returns 0 after sweep;
  distinct lottery winners; `poolBalance` zeroed at death. 50 tests passing.

---

## 3. Deploy steps (run in order)

```bash
# 0. From hardhat-monad/, with .env: PRIVATE_KEY (deployer), and a mainnet RPC.
cd hardhat-monad

# 1. EDIT ignition/parameters/mainnet-v2.json:
#    - set "treasury" to your Safe multisig (placeholder 0x..01 fails the check on purpose)
#    - confirm pythEntropy / pythProvider / randomnessGas (already filled + verified)
#    - review "k" (economic — see TODO #3 below)

# 2. Pre-flight: validates params, chain 143, deployer balance >= 1 MON
MONAD_NETWORK=mainnet npx hardhat run scripts/pre-deploy-check.ts --network monadMainnet

# 3. Deploy the stack (impl + PythEntropyProvider + factory + trophy, wires trophy)
npx hardhat ignition deploy ignition/modules/ClacFactoryV2.ts \
  --parameters ignition/parameters/mainnet-v2.json --network monadMainnet

# 4. Verify contracts on the explorer
npx hardhat ignition verify <deployment-id> --network monadMainnet
```

Post-deploy on-chain sanity (do BEFORE opening creation):
- `factory.publicCreation()` should be the value you want at launch (default false → owner-only).
- Create one test token, buy from 2 wallets, let it die, `requestDeath`, confirm the Pyth
  callback flips `lotterySeedReady`, run `finalizeLottery`, `claim`, then test `mintTrophy`.
  This is the real end-to-end validation against the live Pyth provider (min token duration
  is 6h, so budget time).

Wire up the apps:
- Backend `.env`: `MONAD_NETWORK=mainnet`, `MONAD_MAINNET_RPC_URL`, `MONAD_MAINNET_WS_URL`,
  `MONAD_FACTORY_ADDRESS_MAINNET=<factory>`, `DATABASE_URL`.
- Frontend `.env`: `NEXT_PUBLIC_FACTORY_ADDRESS=<factory>`, mainnet RPC/WS, backend URL.
- Run the DB migration (TODO #4) and start the keeper (TODO #5).

---

## 4. Human-only TODOs that BLOCK launch

1. **External security audit** — funds-holding contracts, never audited. Do not launch
   real money without one.
2. **Owner + treasury = Safe multisig.** Deploy from / transfer ownership to a multisig
   (`transferOwnership` → `acceptOwnership`, 2-step). Set `treasury` to the multisig.
3. **Validate `k` (defaultK = 1e10)** against real MON values — simulate the buy curve and
   price for a 0.5 MON initial buy; make sure the economics feel right before launch.
4. **Run the Prisma migration** for the new columns (`lotterySeedReady`, and `swept` already
   existed): `cd clacl_backend && npx prisma migrate dev --name add_lottery_seed_ready`
   (or your `prisma:migrate` bootstrap against the prod DB).
5. **Deploy + fund + monitor the keeper**: `KEEPER_PRIVATE_KEY=0x... MONAD_NETWORK=mainnet
   KEEPER_TRIGGER_DEATHS=true pnpm keeper` under a supervisor (PM2/systemd/container).
   Keep the wallet funded (~0.77 MON per death + gas). Alert if it stops.
6. **Dedicated mainnet RPC** — the public RPC's rate limit crashed the indexer on testnet.
   Use a paid/dedicated endpoint for the indexer and keeper.

## 5. Decisions to make (not blockers, but decide before launch)

- **Emergency pause?** There is none today; only `setPublicCreation(false)` stops *new*
  tokens — live tokens keep trading. Decide if that's acceptable or add a pause.
- **MAX_HOLDERS griefing** — an attacker can fill 2000 holder slots (~20 MON + gas) to lock
  out new buyers of a token. Decide on a mitigation (higher MIN_BUY, etc.) or accept it.
- **volume24h** depends on a 5-min cron to stay accurate; if the cron dies it grows
  unbounded. Add monitoring.
- **Token transfers**: clac tokens are not ERC20 (no `transfer`/DEX) by design — make sure
  marketing/UX doesn't imply otherwise.
