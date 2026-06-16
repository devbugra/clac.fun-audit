import hre from "hardhat";
import { parseEther, formatEther } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const DURATION_6H = 21600n;
const K = 100_000_000n;

async function main() {
  const [owner, treasury] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();

  const tokenImpl = await hre.viem.deployContract("ClacTokenImpl", []);
  const mockProvider = await hre.viem.deployContract("MockRandomnessProvider", [0n]);
  const factory = await hre.viem.deployContract("ClacFactoryV2", [
    tokenImpl.address,
    treasury.account.address,
    K,
    mockProvider.address,
    ZERO,
  ]);

  // creationFee is 0 by default; initial buy must be >= minInitialBuy (0.5 MON)
  const initialBuys = [parseEther("0.5"), parseEther("1"), parseEther("5")];

  console.log("=== createToken gas ===");
  for (const buy of initialBuys) {
    const tx = await factory.write.createToken(
      ["Test Token Name", "TEST", "ipfs://Qm.../image.png", DURATION_6H, 0n],
      { value: buy, account: owner.account },
    );
    const r = await publicClient.waitForTransactionReceipt({ hash: tx });
    console.log(
      `initialBuy=${formatEther(buy)} MON  ->  gasUsed=${r.gasUsed.toString()}`,
    );
  }

  // Cost in MON at a few gas prices (Monad testnet typical)
  console.log("\n=== MON cost @ gas prices (using ~last gasUsed) ===");
  const tx = await factory.write.createToken(
    ["N", "N", "", DURATION_6H, 0n],
    { value: parseEther("0.5"), account: owner.account },
  );
  const r = await publicClient.waitForTransactionReceipt({ hash: tx });
  const g = r.gasUsed;
  for (const gwei of [50n, 100n, 200n]) {
    const cost = (g * gwei * 10n ** 9n);
    console.log(`gasUsed=${g}  @ ${gwei} gwei  =>  ${formatEther(cost)} MON`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
