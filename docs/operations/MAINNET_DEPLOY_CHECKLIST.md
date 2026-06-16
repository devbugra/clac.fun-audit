# clac.fun — Mainnet Deploy Checklist

Companion to `MAINNET_RUNBOOK.md`. This is the step-by-step gate for going live,
updated for the hardening round of **2026-06-14**. Read top to bottom; do not skip
the BLOCKER items.

> Tikleri (`[ ]` → `[x]`) iş bittikçe doldur. BLOCKER işaretli maddeler tamamlanmadan
> gerçek parayla mainnet'e çıkma.

---

## 0. What changed in this hardening round (re-test + re-audit scope)

These are **new contract/keeper changes** since the last "50 tests passing" baseline.
Anything that touches the contracts resets the audited surface — make sure the audit
covers the final code below.

- **Emergency pause (factory).** `ClacFactoryV2.pause()` / `unpause()` (owner-only).
  While paused, `createToken` and every clone's `buy()` revert. **Exit paths are never
  gated**: `sell`, `claim`, `withdrawFees`, `requestDeath`, `finalizeLottery`,
  `forceFinalize`, `sweepUnclaimed` always work — a pause can stop new risk-in but can
  never trap funds already in a token.
- **MAX_HOLDERS anti-griefing.** Once a token reaches `HOLDER_SOFT_CAP` (1500) holders,
  opening a *new* holder slot requires `msg.value >= MIN_BUY_NEAR_CAP` (0.1 MON). Raises
  the cost of filling all 2000 slots to lock out new buyers from ~20 MON to ~65 MON.
  Existing holders and tokens below the soft cap are unaffected; lottery accounting is
  untouched.
- **Keeper health endpoint.** `lottery-keeper.ts` now serves `GET /health` (503 when
  unhealthy) and warns on low signer balance. Point a monitor at it (see §6).
- **Tests:** `57 passing` (was 50). New: `Emergency pause` (5), `MAX_HOLDERS griefing
  mitigation` (2). Test-only `ClacTokenImplHarness.sol` is **never deployed** (no
  ignition module references it).

Run before anything else:

```bash
cd hardhat-monad && npx hardhat test    # expect: 57 passing
```

- [ ] `57 passing` locally
- [ ] Audit scope updated to include pause + near-cap changes

---

## 1. BLOCKER — External security audit

Funds-holding contracts, still unaudited. **Do not launch real money without one.**

- [ ] Audit engaged against the exact commit you will deploy
- [ ] All HIGH/CRITICAL findings fixed or formally accepted
- [ ] Re-run `npx hardhat test` after any fix → green

---

## 2. BLOCKER — Owner + treasury = Safe multisig

The owner can pause trading, change defaults, and set treasury; treasury receives all
fees. A single EOA here is a single point of failure. Use a Gnosis Safe.

1. Create a Safe (e.g. https://app.safe.global) on Monad mainnet (chainId 143).
   Recommend 2-of-3 or 3-of-5 signers on separate hardware.
2. Set it as `treasury` in `ignition/parameters/mainnet-v2.json`:
   - [ ] `treasury` = Safe address (NOT the `0x..01` placeholder — it fails the check)
3. After deploy, transfer factory ownership to the Safe (2-step):
   ```bash
   # from the deployer EOA:
   #   factory.transferOwnership(SAFE_ADDRESS)
   # then from the Safe (propose + execute):
   #   factory.acceptOwnership()
   ```
   - [ ] `factory.owner()` == Safe
   - [ ] `factory.pendingOwner()` == 0x0
4. Keep the deployer EOA only for deployment; it holds no privileges after step 3.

- [ ] treasury = Safe, ownership transferred and accepted

---

## 3. BLOCKER — Validate `k` economics

`defaultK = 1e10`. Confirm the curve feels right at real MON values before launch.

```bash
cd hardhat-monad
npx hardhat run scripts/measure-create-gas.ts --network monadMainnet   # sanity, optional
```

- [ ] Simulated a 0.5 MON initial buy → token count / price reasonable
- [ ] Simulated buys up the curve → no surprising price cliffs
- [ ] Team signed off on the economics

---

## 4. BLOCKER — Dedicated mainnet RPC

The public RPC's rate limit crashed the indexer on testnet. Use a paid/dedicated
endpoint for **indexer and keeper** (they poll constantly).

- [ ] Dedicated RPC URL provisioned
- [ ] `MONAD_MAINNET_RPC_URL` / `MONAD_MAINNET_WS_URL` point at it
- [ ] Verified rate limits are comfortable for the indexer's poll rate

---

## 5. BLOCKER — Production DB migration

```bash
cd clacl_backend
# against the PROD DATABASE_URL:
pnpm prisma:migrate           # runs scripts/prisma-bootstrap.mjs
# or: npx prisma migrate deploy
```

- [ ] Migration applied to prod DB (incl. `lotterySeedReady`, `swept`)
- [ ] `npx prisma migrate status` → up to date

---

## 6. Deploy + wire up

```bash
cd hardhat-monad
# .env: PRIVATE_KEY (deployer with >=1 MON), mainnet RPC

# 6a. Pre-flight (validates params, chain 143, balance, rejects placeholder treasury)
MONAD_NETWORK=mainnet npx hardhat run scripts/pre-deploy-check.ts --network monadMainnet

# 6b. Deploy stack (impl + PythEntropyProvider + factory + trophy, wires trophy)
npx hardhat ignition deploy ignition/modules/ClacFactoryV2.ts \
  --parameters ignition/parameters/mainnet-v2.json --network monadMainnet

# 6c. Verify on explorer
npx hardhat ignition verify <deployment-id> --network monadMainnet
```

Post-deploy on-chain sanity (BEFORE opening creation):

- [ ] `factory.paused()` == false
- [ ] `factory.publicCreation()` == intended launch value (default false = owner-only)
- [ ] `factory.treasury()` == Safe
- [ ] End-to-end on live Pyth: create 1 token, buy from 2 wallets, let it die (min 6h),
      `requestDeath` → confirm Pyth callback flips `lotterySeedReady` → `finalizeLottery`
      → `claim` → `mintTrophy`.

Wire the apps:
- [ ] Backend `.env`: `MONAD_NETWORK=mainnet`, RPC/WS, `MONAD_FACTORY_ADDRESS_MAINNET`, `DATABASE_URL`
- [ ] Frontend `.env`: `NEXT_PUBLIC_FACTORY_ADDRESS`, mainnet RPC/WS, backend URL

---

## 7. Keeper deploy + monitoring (new health endpoint)

```bash
cd clacl_backend
KEEPER_PRIVATE_KEY=0x... MONAD_NETWORK=mainnet KEEPER_TRIGGER_DEATHS=true \
  KEEPER_HEALTH_PORT=8787 KEEPER_MIN_BALANCE_MON=2 \
  pnpm keeper
```

- [ ] Keeper runs under a supervisor (PM2 / systemd / container with restart policy)
- [ ] Keeper wallet funded (≈0.77 MON per death + gas) and **auto-top-up or alert** set
- [ ] Uptime monitor hits `http://<keeper-host>:8787/health`:
      - 200 = healthy; **503 = page someone** (stale loop, tick error, or low balance)
- [ ] Low-balance alert wired (health JSON `balanceLow:true` / log line `LOW BALANCE`)
- [ ] `volume24h` 5-min cron is monitored (if it dies, volume grows unbounded)

Health check shape:

```bash
curl -s localhost:8787/health | jq
# { "ok": true, "signer": "0x..", "lastTickAgoMs": 1200, "balanceMON": "4.1",
#   "balanceLow": false, "actions": 3, "lastError": null }
```

---

## 8. Emergency pause — operating procedure (new capability)

The pause is the emergency brake decided on for this launch. It is **owner-only** (the
Safe). It stops new buys + new token creation across the whole platform; it never blocks
exits.

To pause (from the Safe):
```
factory.pause()      # paused = true
```
To resume:
```
factory.unpause()    # paused = false
```

- [ ] At least 2 signers know how to propose+execute `pause()` quickly
- [ ] Incident runbook (`INCIDENT_RESPONSE_RUNBOOK.md`) references this procedure
- [ ] (Nice-to-have, not a blocker) Frontend reads `factory.paused()` and disables the
      buy button when true, so users don't submit reverting txs. Backend/frontend
      factory ABI must add `paused`/`pause`/`unpause`/`PausedSet` to surface it.

---

## 9. Go / No-Go gate

Launch only when every BLOCKER above is checked, plus:

- [ ] `57 passing` on the deployed commit
- [ ] Audit clean / accepted
- [ ] Owner + treasury = Safe, verified on-chain
- [ ] Keeper green on `/health`, funded, supervised
- [ ] Indexer caught up, reorg-safe (`finalityBlocks` set), on dedicated RPC
- [ ] One full mainnet death→claim→trophy cycle observed end-to-end
- [ ] Pause procedure rehearsed by signers

---

## Residual risks accepted at launch (document the decision)

- **MAX_HOLDERS griefing** is *mitigated, not eliminated* — filling 2000 slots now costs
  ~65 MON instead of ~20. Accept or raise `MIN_BUY_NEAR_CAP` further before launch.
- **Creator centralization**: initial buy may take up to 79.31% of supply in one tx (by
  design). Be transparent in marketing.
- **Tokens are not ERC20** (no transfer/DEX) by design — UX must not imply otherwise.
