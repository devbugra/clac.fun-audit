# clac.fun — Internal Security Review (v2 contracts)

**Date:** 2026-06-14
**Scope:** `ClacTokenImpl.sol`, `ClacFactoryV2.sol`, `BondingCurve.sol`, `PythEntropyProvider.sol`, `ClacTrophyNFT.sol`, interfaces.
**Method:** 4 parallel independent adversarial reviews (reentrancy/external-calls · arithmetic/accounting · access-control/lifecycle · economic/randomness/DoS), each finding cross-checked manually; Slither 0.11.5 static analysis (solc 0.8.28); full test suite.

> ⚠️ **This is NOT a substitute for an external audit.** Some of the reviewed code was
> written/changed in-house, so this review is not fully independent. Its value is to
> raise the floor and make the paid external audit faster/cheaper. Item **D1 (owner
> trust model)** and the economic items still need the external audit's sign-off.

**Headline:** No Critical or High **exploitable** bug was found. Funds cannot be
permanently locked in any death/lottery state, conservation invariants hold, and there
is no reentrancy/DoS that lets an attacker drain or brick a token. The main residual is a
**trust assumption on the factory owner** (mitigated by the multisig requirement, with a
timelock recommended), plus economic/game-theory concentration of the lottery (by design).

---

## Severity summary

| ID | Severity | Title | Status |
|----|----------|-------|--------|
| F1 | Low | `forceFinalize` could skip an already-delivered lottery seed | ✅ Fixed + test |
| F2 | Low | `requestDeath` refunded the caller before finalizing (CEI) | ✅ Fixed |
| F3 | Low | Misleading ReentrancyGuard comment + unpinned OZ version | ✅ Fixed (comment + pin) |
| F4 | Info | Lottery comment overstated Sybil-resistance | ✅ Fixed (comment) |
| D1 | **Med–High (trust)** | Malicious/compromised owner can steer lottery + death-tax on **new** tokens | 📋 Document + multisig + recommend timelock |
| D2 | Low | Binary-search leaves a few-wei curve surplus (masked by pool cap) | 📋 Optional fix |
| D3 | Med (by-design) | Creator 79.31% + Sybil wallets concentrate lottery/pro-rata | 📋 Design decision |
| D4 | Low | Provider hiccup at death downgrades token to no-lottery, no retry | 📋 Accept / optional |
| D5 | Info (FP) | Slither `reentrancy-eth` on the provider-call path | 📋 Guarded, not exploitable |

---

## Fixed in this review (code changed + tests green)

### F1 — `forceFinalize` could skip a delivered lottery seed → `require(!lotterySeedReady)`
If the randomness seed arrived but nobody had yet called `finalizeLottery`, a griefer could
call `forceFinalize` after the 1h timeout to fold the 20% lottery into pro-rata, skipping
the draw. No funds lost, but it defeats a delivered lottery. **Fix:** `forceFinalize` now
reverts with `"Seed ready: call finalizeLottery"` when `lotterySeedReady` is true — once a
seed exists, the permissionless (always-succeeds) `finalizeLottery` is the only path.
New test: *"forceFinalize cannot skip a delivered seed."*

### F2 — `requestDeath` refund-before-finalize → reordered to CEI
On the provider-failure and no-lottery paths, the caller's MON refund (`_sendMON`) ran
**before** `_finalizeNoLottery()` wrote state. The `nonReentrant` guard already made this
non-exploitable, but it violated checks-effects-interactions and Slither flagged it.
**Fix:** finalize first, then refund. Slither `reentrancy-eth` dropped from 2 findings to 1.

### F3 — ReentrancyGuard comment was wrong; OZ version unpinned
The doc-comment claimed the guard relies on `_status = 0` at slot 0 (pre-v5.1 behavior).
The vendored OZ is **5.6.1**, which stores status in an ERC-7201 namespaced slot. The guard
**does** work on clones (it checks `slot == ENTERED(2)`, so an un-constructed 0 reads as
not-entered), but the reasoning was outdated and `package.json` used `^5.6.1` (caret), so a
future `npm install` could pull a release that changes the semantics and brick every clone.
**Fix:** corrected the comment to describe the real mechanism, and **pinned OZ to exact
`5.6.1`**.

### F4 — "without replacement" comment overstated Sybil-resistance
The `_runLottery` comment implied the without-replacement draw stops a large holder from
sweeping prizes. It only stops one **address** winning twice — not a single actor using
many wallets, nor a creator holding a supermajority of weight. **Fix:** comment now states
the lottery is stake-weighted and **not** Sybil-resistant.

---

## For the external audit / product decision (not changed in code)

### D1 — Owner trust model (most important) — Med–High trust assumption
`defaultRandomnessProvider` and `treasury` are owner-mutable and injected into every
**newly created** token (existing tokens are unaffected — both are fixed per-clone at
init). A malicious or compromised factory owner could, for tokens created **after** the
change:
- point `defaultRandomnessProvider` at a contract it controls, then deliver an
  attacker-chosen seed in `fulfillRandomness` and **steer the 20% lottery pool** to its
  own addresses;
- redirect protocol fee + 3% death tax via `setTreasury`.

The **77% pro-rata pool is NOT stealable** (it pays strictly proportional to balances, with
no owner input), which bounds the blast radius. Funds also can never be **locked** by a bad
provider (the `forceFinalize` timeout + `requestDeath` try/catch handle that).

**Mitigations:**
1. **Owner = Safe multisig** (already a launch blocker) — removes the "single compromised
   key" path.
2. **Recommended:** add a **timelock** on `setRandomnessProvider` / `setTreasury` so users
   can see a change coming and avoid creating tokens under a new provider.
3. **Strongest (needs audit sign-off):** mix the provider-delivered randomness with
   `block.prevrandao` at `finalizeLottery` time so a malicious provider can't fully control
   the draw — but this introduces a (smaller) validator-grinding surface, so weigh it with
   the external auditor rather than changing it unilaterally now.

### D2 — Binary-search curve surplus (Low, solvency-safe)
`_getTokensForMON` rounds tokens up to the MON budget, so the curve's sell-value of the
minted supply can exceed cumulative deposits by a few wei. Fully neutralized at runtime by
the `grossRevenue > poolBalance` cap in `sell` (the pool can never overpay), and a
buy→sell round-trip is never profitable after the 1.5% fees (fuzzed). **Optional cleanliness
fix:** charge the buyer the exact `getBuyCost(...)` and refund the dust, making
`poolBalance >= sellRevenue(supply,supply)` an exact invariant instead of cap-enforced.

### D3 — Lottery concentration (Med, by design)
The creator's atomic initial buy may take up to 79.31% of supply (bypassing the 10% whale
cap) and counts fully as lottery weight; lottery weight is linear, so splitting stake across
many wallets (Sybil) increases expected winnings. This is inherent to a permissionless,
stake-weighted lottery and partly intended for a memecoin launcher. If undesired, options:
sub-linear (e.g. sqrt) weighting, a per-address lottery-weight cap, or excluding/discounting
the creator's initial buy from lottery weight. **Product decision** — documented, not changed.

### D4 — Provider hiccup downgrades to no-lottery (Low)
If the provider's `getFee()`/`requestRandomness` reverts at the exact death moment,
`requestDeath` permanently finalizes the token lottery-less (folds 20% into pro-rata) with
no retry. No funds lost; a fairness/liveness degradation only. Acceptable given Pyth's
reliability; optionally add a one-shot re-request window.

### D5 — Slither `reentrancy-eth` (Info, false positive)
The remaining flag is the `requestRandomness` provider call followed by `_finalizeNoLottery`
on the catch path. `requestDeath` is `nonReentrant`; the provider cannot reenter any
state-changing function, and a reverting `requestRandomness` reverts its own side effects.
Not exploitable — acknowledged.

---

## Verified SAFE (high-value confirmations)

- **No permanent fund lock** in any reachable death/lottery state: `forceFinalize` (anyone,
  after 1h) + `requestDeath` try/catch fallback + `sweepUnclaimed` + `withdrawFees` always
  provide an exit.
- **No double-finalize:** a late `fulfillRandomness` after `forceFinalize` reverts
  (`!deathFinalized` guard); every finalize path is one-shot.
- **Conservation:** death carve-up sums exactly to `poolBalance` (which is zeroed); claim
  pro-rata sum ≤ `proRataPool` (floor division); lottery share + dust = `lotteryPool`. The
  invariant `sum(balances) == virtualSupply == totalSupplySnapshot` holds (sells frozen at
  death). Verified by the conservation test + fuzzing.
- **No overflow** at `k = 1e10`, `MAX_SUPPLY = 1e9 ether` (max intermediate ~138 bits).
- **Pull-payment everywhere:** no griefing-via-reverting-receiver DoS; lottery
  finalization sends no MON, so a contract winner cannot brick the draw.
- **Reentrancy guard effective on clones** (OZ 5.6.1, verified).
- **`ClacTrophyNFT.mint` access control** sound (registered-token + `msg.sender == token`).
- **`fulfillRandomness`** replay / double-delivery / wrong-sequence all blocked.
- **`_runLottery`** never selects `address(0)`, never sticks, never double-pays an address.
- **Initialization:** impl self-init blocked; clone double-init blocked; not front-runnable
  (deploy+init atomic in `createToken`).
- **`_runLottery` gas** (~tens of M at 2000 holders) fits Monad's 200M block; decoupled
  from the provider callback.

---

## Test & tooling status
- **58/58 Hardhat tests passing** (50 original + pause/holder/forceFinalize additions).
- **Slither 0.11.5:** only Low/Info detectors remain — `timestamp` (intentional, time-based
  death), `divide-before-multiply` (intentional precision/dust patterns),
  `incorrect-equality` (`amount==0`, sequence match), `missing-zero-check` (trophy=0 is
  intentional), `reentrancy-eth` (D5, guarded), plus test-only/mock noise. No
  high-impact detector fired on production logic.

## Recommended pre-launch actions (security-specific)
1. **External audit** covering the final commit (incl. the pause/holder/forceFinalize/CEI changes).
2. **Owner + treasury = Safe multisig** (blocker) and **consider a timelock** on
   `setRandomnessProvider` / `setTreasury` (D1).
3. Decide on the lottery concentration policy (D3) and document it for users.
