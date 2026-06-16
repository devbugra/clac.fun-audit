import hre from "hardhat";
import { parseEther, createWalletClient, custom, getAddress, keccak256, toBytes } from "viem";

const ZERO = "0x0000000000000000000000000000000000000000" as const;
const DURATION_6H = 21600n;
const K = 10_000_000_000n; // matches mainnet-v2.json
const HOLDER_COUNTS = [100, 250, 500];

async function main() {
  const [owner, treasury] = await hre.viem.getWalletClients();
  const publicClient = await hre.viem.getPublicClient();
  const transport = custom(hre.network.provider);
  const chainId = await publicClient.getChainId();
  const chain = {
    id: chainId,
    name: "hardhat",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  } as const;
  const results: { holders: number; gas: bigint }[] = [];

  console.log("Measuring _finalizeDeath (lottery) gas via manualFulfill\n");

  for (const N of HOLDER_COUNTS) {
    const tokenImpl = await hre.viem.deployContract("ClacTokenImpl", []);
    const mock = await hre.viem.deployContract("MockRandomnessProvider", [0n]);
    const factory = await hre.viem.deployContract("ClacFactoryV2", [
      tokenImpl.address, treasury.account.address, K, mock.address, ZERO,
    ]);
    await mock.write.setManualMode([true]);

    // Big initial buy raises supply so later small buys stay under the 10% cap.
    const tx = await factory.write.createToken(
      ["GasTest", "GAS", "", DURATION_6H, 0n],
      { value: parseEther("400"), account: owner.account },
    );
    await publicClient.waitForTransactionReceipt({ hash: tx });
    const tokenAddr = await factory.read.allTokens([(await factory.read.tokenCount()) - 1n]);
    const token = await hre.viem.getContractAt("ClacTokenImpl", tokenAddr);

    await hre.network.provider.send("evm_increaseTime", [60]); // past anti-sniper
    await hre.network.provider.send("evm_mine", []);

    let ok = 0;
    for (let i = 0; i < N; i++) {
      const addr = getAddress("0x" + (i + 0x1000).toString(16).padStart(40, "0"));
      await hre.network.provider.send("hardhat_setBalance", [addr, "0x3635C9ADC5DEA00000"]);
      await hre.network.provider.send("hardhat_impersonateAccount", [addr]);
      const wc = createWalletClient({ account: addr, chain, transport });
      const h = await hre.viem.getContractAt("ClacTokenImpl", tokenAddr, { client: { wallet: wc } });
      // first 3 are eligible whales (big weight), rest are dust holders
      const amount = i < 3 ? parseEther("20") : parseEther("0.05");
      try {
        await h.write.buy([0n], { value: amount, account: addr });
        ok++;
      } catch (e: any) {
        if (i < 5) console.log(`  buy ${i} reverted: ${e.shortMessage ?? e.message}`);
      }
    }

    const holders = Number(await token.read.totalHolders());

    await hre.network.provider.send("evm_increaseTime", [Number(DURATION_6H) + 1]);
    await hre.network.provider.send("evm_mine", []);
    const reqTx = await token.write.requestDeath([], { value: 0n, account: owner.account });
    await publicClient.waitForTransactionReceipt({ hash: reqTx });

    const seq = await token.read.deathSequenceNumber();
    const seed = keccak256(toBytes("0xdeadbeef"));
    // (1) provider callback — now only STORES the seed
    const cbTx = await mock.write.manualFulfill([seq, seed]);
    const cb = await publicClient.waitForTransactionReceipt({ hash: cbTx });
    // (2) the heavy draw runs here, as an ordinary block-gas-bound transaction
    const finTx = await token.write.finalizeLottery([], { account: owner.account });
    const fin = await publicClient.waitForTransactionReceipt({ hash: finTx });
    const winners = await token.read.getLotteryWinners();
    const distinct = new Set(winners.filter((w: string) => w !== ZERO)).size;

    results.push({ holders, gas: fin.gasUsed });
    console.log(`holders=${holders}  callback(seed-store)=${cb.gasUsed}  finalizeLottery=${fin.gasUsed}  winners=${distinct}`);
  }

  // linear extrapolation to MAX_HOLDERS = 2000
  if (results.length >= 2) {
    const a = results[0], b = results[results.length - 1];
    const slope = Number(b.gas - a.gas) / (b.holders - a.holders);
    const est2000 = Number(a.gas) + slope * (2000 - a.holders);
    console.log(`\nper-holder slope ≈ ${slope | 0} gas`);
    console.log(`extrapolated gas @ 2000 holders ≈ ${(est2000 | 0).toLocaleString()}`);
    console.log(`configured randomnessGas (callbackGasLimit) = 1,500,000`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
