// Start the 2-step ownership transfer of ClacFactoryV2 to a new owner (the Safe multisig).
// This only calls transferOwnership(NEW_OWNER) from the current owner; the transfer does
// NOT complete until NEW_OWNER calls acceptOwnership() (do that from the Safe).
//
// Usage:
//   FACTORY=0x... NEW_OWNER=0xSafe \
//     pnpm hardhat run scripts/transfer-ownership.ts --network monadMainnet

import hre from "hardhat";

const ZERO = "0x0000000000000000000000000000000000000000";

function isAddress(a: string) {
  return /^0x[0-9a-fA-F]{40}$/.test(a);
}

async function main() {
  const factoryAddr = (process.env.FACTORY ?? "").trim();
  const newOwner = (process.env.NEW_OWNER ?? "").trim();
  if (!factoryAddr) throw new Error("FACTORY env required");
  if (!isAddress(newOwner)) throw new Error("NEW_OWNER must be a valid address");
  if (newOwner.toLowerCase() === ZERO) throw new Error("NEW_OWNER cannot be the zero address");

  const publicClient = await hre.viem.getPublicClient();
  const [walletClient] = await hre.viem.getWalletClients();
  const factory = await hre.viem.getContractAt(
    "ClacFactoryV2",
    factoryAddr as `0x${string}`,
  );

  const owner = await factory.read.owner();
  if (owner.toLowerCase() !== walletClient.account.address.toLowerCase()) {
    throw new Error(
      `Connected wallet ${walletClient.account.address} is not the factory owner ${owner}.`,
    );
  }
  if (newOwner.toLowerCase() === owner.toLowerCase()) {
    console.log("NEW_OWNER is already the owner. Nothing to do.");
    return;
  }

  // Warn (don't block) if the new owner has no code — a multisig should be a contract.
  const code = await publicClient.getBytecode({ address: newOwner as `0x${string}` });
  if (!code || code === "0x") {
    console.log(`⚠️  NEW_OWNER ${newOwner} has no contract code — is it really the Safe?`);
  }

  console.log(`Current owner : ${owner}`);
  console.log(`New owner     : ${newOwner}`);

  const tx = await factory.write.transferOwnership([newOwner as `0x${string}`]);
  await publicClient.waitForTransactionReceipt({ hash: tx });
  const pending = await factory.read.pendingOwner();

  console.log(`\n✅ transferOwnership sent (tx ${tx}).`);
  console.log(`pendingOwner = ${pending}`);
  console.log(
    `\nNEXT: from ${newOwner} (the Safe), call factory.acceptOwnership() to complete the transfer.\n` +
      `Until then, the current owner ${owner} retains all privileges.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
