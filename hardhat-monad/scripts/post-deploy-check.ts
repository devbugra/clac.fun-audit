// Post-deploy on-chain sanity check for a deployed ClacFactoryV2.
// Reads the live factory state and flags anything that should block opening creation:
//   - owner still an EOA (ownership not handed to the multisig)
//   - treasury a placeholder / EOA you didn't expect
//   - factory unexpectedly paused
//   - randomness provider / trophy unset
//
// Usage:
//   FACTORY=0x... [EXPECTED_OWNER=0xSafe] [EXPECTED_TREASURY=0xSafe] \
//     pnpm hardhat run scripts/post-deploy-check.ts --network monadMainnet

import hre from "hardhat";

const ZERO = "0x0000000000000000000000000000000000000000";
const PLACEHOLDERS = new Set([ZERO, "0x0000000000000000000000000000000000000001"]);

function eq(a?: string, b?: string) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

async function main() {
  const factoryAddr = (process.env.FACTORY ?? "").trim();
  if (!factoryAddr) throw new Error("FACTORY env required");
  const expectedOwner = (process.env.EXPECTED_OWNER ?? "").trim();
  const expectedTreasury = (process.env.EXPECTED_TREASURY ?? "").trim();

  const publicClient = await hre.viem.getPublicClient();
  const chainId = await publicClient.getChainId();
  const factory = await hre.viem.getContractAt(
    "ClacFactoryV2",
    factoryAddr as `0x${string}`,
  );

  const [
    owner,
    pendingOwner,
    treasury,
    paused,
    publicCreation,
    creationFee,
    minInitialBuy,
    defaultK,
    randomness,
    trophy,
    impl,
    tokenCount,
  ] = await Promise.all([
    factory.read.owner(),
    factory.read.pendingOwner(),
    factory.read.treasury(),
    factory.read.paused(),
    factory.read.publicCreation(),
    factory.read.creationFee(),
    factory.read.minInitialBuy(),
    factory.read.defaultK(),
    factory.read.defaultRandomnessProvider(),
    factory.read.defaultTrophyNFT(),
    factory.read.tokenImplementation(),
    factory.read.tokenCount(),
  ]);

  console.log(`Chain ID         : ${chainId}`);
  console.log(`Factory          : ${factoryAddr}`);
  console.log(`Implementation   : ${impl}`);
  console.log(`Owner            : ${owner}`);
  console.log(`Pending owner    : ${pendingOwner}`);
  console.log(`Treasury         : ${treasury}`);
  console.log(`Paused           : ${paused}`);
  console.log(`Public creation  : ${publicCreation}`);
  console.log(`Creation fee     : ${creationFee}`);
  console.log(`Min initial buy  : ${minInitialBuy}`);
  console.log(`Default K        : ${defaultK}`);
  console.log(`Randomness prov. : ${randomness}`);
  console.log(`Trophy NFT       : ${trophy}`);
  console.log(`Token count      : ${tokenCount}`);

  const warns: string[] = [];
  const fails: string[] = [];

  // Hard problems.
  if (PLACEHOLDERS.has(treasury.toLowerCase()))
    fails.push(`treasury is a placeholder (${treasury}).`);
  if (eq(randomness, ZERO)) fails.push("randomness provider is unset (0x0).");
  if (eq(impl, ZERO)) fails.push("implementation is unset (0x0).");

  // Governance hygiene.
  if (expectedOwner && !eq(owner, expectedOwner))
    fails.push(`owner ${owner} != EXPECTED_OWNER ${expectedOwner}.`);
  if (expectedTreasury && !eq(treasury, expectedTreasury))
    fails.push(`treasury ${treasury} != EXPECTED_TREASURY ${expectedTreasury}.`);
  if (!expectedOwner)
    warns.push("EXPECTED_OWNER not set — cannot verify ownership is the multisig.");
  if (!eq(pendingOwner, ZERO))
    warns.push(`ownership transfer in progress (pendingOwner=${pendingOwner}); call acceptOwnership.`);
  if (paused) warns.push("factory is PAUSED — buys/creation are blocked.");
  if (eq(trophy, ZERO)) warns.push("trophy NFT is unset — mintTrophy will fail until set.");
  if (publicCreation) warns.push("publicCreation is TRUE — anyone can create tokens already.");

  console.log("");
  for (const w of warns) console.log(`⚠️  ${w}`);
  for (const f of fails) console.log(`❌ ${f}`);

  if (fails.length > 0) {
    console.log(`\n❌ ${fails.length} blocking issue(s). Do NOT open creation yet.`);
    process.exit(1);
  }
  console.log(`\n✅ No blocking issues.${warns.length ? ` (${warns.length} warning(s) above)` : ""}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
