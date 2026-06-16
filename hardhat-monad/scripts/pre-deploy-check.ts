import hre from "hardhat";
import mainnetParams from "../ignition/parameters/mainnet-v2.json";

const ZERO_OR_PLACEHOLDER_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x0000000000000000000000000000000000000001",
]);

async function main() {
  const [deployer] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();

  const address = deployer.account.address;
  const balance = await publicClient.getBalance({ address });
  const balanceMON = Number(balance) / 1e18;

  console.log("Deployer :", address);
  console.log("Balance  :", balanceMON.toFixed(4), "MON");

  const chainId = await publicClient.getChainId();
  console.log("Chain ID :", chainId);

  const params = (mainnetParams as Record<string, Record<string, string>>)
    .ClacFactoryV2Module;
  if (!params) {
    throw new Error(
      "mainnet-v2.json missing ClacFactoryV2Module section.",
    );
  }

  const requiredAddressKeys = ["treasury", "pythEntropy", "pythProvider"];
  for (const key of requiredAddressKeys) {
    const value = params[key];
    if (!value) {
      throw new Error(`Param ${key} is empty in mainnet-v2.json.`);
    }
    if (ZERO_OR_PLACEHOLDER_ADDRESSES.has(value.toLowerCase())) {
      throw new Error(
        `Param ${key} is a placeholder address: ${value}. Update mainnet-v2.json before deploying.`,
      );
    }
  }

  const requiredNumericKeys = ["k", "randomnessGas"];
  for (const key of requiredNumericKeys) {
    const value = params[key];
    if (!value) throw new Error(`Param ${key} is empty in mainnet-v2.json.`);
    let parsed: bigint;
    try {
      parsed = BigInt(value);
    } catch {
      throw new Error(`Param ${key} is not a valid integer: ${value}`);
    }
    if (parsed <= 0n) {
      throw new Error(`Param ${key} must be > 0, got ${value}.`);
    }
  }

  console.log("Treasury :", params.treasury);
  console.log("Pyth E.  :", params.pythEntropy);
  console.log("Pyth Pv. :", params.pythProvider);
  console.log("K        :", params.k);
  console.log("Gas Lim. :", params.randomnessGas);

  if (balanceMON < 1) {
    throw new Error("Insufficient balance. Need at least 1 MON for deployment.");
  }

  if (chainId !== 143) {
    throw new Error(`Expected chain 143 (Monad Mainnet), got ${chainId}.`);
  }

  console.log("\n✅ Pre-deploy check passed. Ready for mainnet.");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
