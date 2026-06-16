import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { ethers } from 'ethers';
import { PrismaService } from '../prisma/prisma.service';
import { activeConfig } from '../config/monad.config';
import { CLAC_FACTORY_V2_ABI, CLAC_TOKEN_V2_ABI } from './contract-v2.abi';
import { CandlesV2Service } from './candles-v2.service';
import { TokensV2Gateway } from './tokens-v2.gateway';

const VOLUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const WEI_PER_ETHER = 10n ** 18n;

@Injectable()
export class BlockchainV2Service implements OnModuleInit {
  private readonly logger = new Logger(BlockchainV2Service.name);

  private provider: ethers.Provider | null = null;
  private factory: ethers.Contract | null = null;
  private isWs = false;

  // Addresses of every token we want live logs for. We subscribe to ALL of
  // them through a SINGLE multiplexed `eth_subscribe(logs)` filter rather than
  // one subscription per token per event. Monad's public testnet RPC
  // (QuickNode-backed) rejects >50 requests/second, and opening 5 events × N
  // tokens of individual subscriptions blew past that on boot and crashed the
  // process with an unhandled `-32007` rejection.
  private readonly tokenAddresses = new Set<string>();

  // Addresses an admin deleted (HiddenTokenV2). The token still lives on-chain,
  // so without this guard bootstrap/resync would re-discover and re-create it.
  // Loaded from DB on init and kept in sync by forgetToken()/unhideToken().
  private readonly hiddenAddresses = new Set<string>();

  // Interface + topic0 hashes used to decode and filter the multiplexed logs.
  private readonly tokenIface = new ethers.Interface(CLAC_TOKEN_V2_ABI);
  private readonly tokenEventNames = [
    'Trade',
    'DeathRequested',
    'LotterySeedReceived',
    'DeathFinalized',
    'Claimed',
    'LotteryWeightChanged',
    'UnclaimedSwept',
  ] as const;
  private readonly tokenEventTopics: string[] = this.tokenEventNames.map(
    (n) => this.tokenIface.getEvent(n)!.topicHash,
  );

  // Live multiplexed subscription handles so we can tear it down + rebuild it
  // when the token set grows or the socket reconnects.
  private tokenLogFilter: any = null;
  private tokenLogListener: ((log: any) => void) | null = null;
  private resubscribeTimer: NodeJS.Timeout | null = null;

  private readonly finalityBlocks = Number(
    process.env.MONAD_FINALITY_BLOCKS ?? 3,
  );
  private readonly replayBlocks = Number(process.env.MONAD_REPLAY_BLOCKS ?? 20);
  private readonly initialBackfillBlocks = Number(
    process.env.MONAD_INITIAL_BACKFILL_BLOCKS ?? 5000,
  );
  private readonly maxLogRange = Number(process.env.MONAD_MAX_LOG_RANGE ?? 100);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: TokensV2Gateway,
    private readonly candles: CandlesV2Service,
  ) {}

  async onModuleInit() {
    if (!activeConfig.factoryAddress) {
      this.logger.warn(
        'MONAD_FACTORY_ADDRESS empty — listener disabled.',
      );
      return;
    }

    await this.loadHiddenAddresses();
    await this.resetSyncStateIfChainChanged();
    await this.connect();
    if (!this.factory || !this.provider) return;

    // Realtime subscriptions; backfill runs in background to not block port bind
    await this.subscribeFactory();
    setTimeout(() => {
      this.bootstrap().catch((err) =>
        this.logger.error(
          `v2 bootstrap failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }, 0);
  }

  // ─────────────────────────────────────────
  //                 SETUP
  // ─────────────────────────────────────────

  private async connect() {
    try {
      const ws = new ethers.WebSocketProvider(activeConfig.wsUrl);
      // Reconnect on unexpected close
      (ws as any).websocket?.addEventListener?.('close', () => {
        this.logger.warn('v2 WS closed — reconnecting in 5s...');
        setTimeout(() => {
          // The old socket is dead and its subscriptions are gone. Drop the
          // stale handles so resubscribeTokenLogs() rebuilds against the new
          // provider instead of trying to off() a defunct subscription.
          this.tokenLogFilter = null;
          this.tokenLogListener = null;
          this.connect()
            .then(async () => {
              await this.subscribeFactory();
              await this.resubscribeTokenLogs();
            })
            .catch((err) =>
              this.logger.error(
                `Reconnect failed: ${err instanceof Error ? err.message : err}`,
              ),
            );
        }, 5_000);
      });
      this.provider = ws;
      this.factory = new ethers.Contract(
        activeConfig.factoryAddress,
        CLAC_FACTORY_V2_ABI,
        this.provider,
      );
      this.isWs = true;
      this.logger.log(`v2 listener connected (WS) at ${activeConfig.wsUrl}`);
    } catch (err) {
      this.logger.warn(
        `v2 WS failed, falling back to HTTP polling: ${err instanceof Error ? err.message : err}`,
      );
      this.provider = new ethers.JsonRpcProvider(activeConfig.rpcUrl);
      this.factory = new ethers.Contract(
        activeConfig.factoryAddress,
        CLAC_FACTORY_V2_ABI,
        this.provider,
      );
      this.isWs = false;
    }
  }

  private async resetSyncStateIfChainChanged() {
    const sync = await this.prisma.syncStateV2.findUnique({ where: { id: 1 } });
    const targetChain = activeConfig.chainId;
    const targetFactory = activeConfig.factoryAddress.toLowerCase();

    // Fresh DB — just seed the sync state row, nothing to wipe.
    if (!sync) {
      await this.prisma.syncStateV2.create({
        data: {
          id: 1,
          lastBlockNumber: 0,
          chainId: targetChain,
          factoryAddress: targetFactory,
        },
      });
      return;
    }

    const chainChanged = sync.chainId !== targetChain;
    const factoryChanged =
      !!sync.factoryAddress &&
      sync.factoryAddress.toLowerCase() !== targetFactory;

    if (!chainChanged && !factoryChanged) {
      // Sync state may pre-date the factoryAddress column being populated.
      // Backfill it without wiping anything.
      if (!sync.factoryAddress) {
        await this.prisma.syncStateV2.update({
          where: { id: 1 },
          data: { factoryAddress: targetFactory },
        });
      }
      return;
    }

    // Chain or factory genuinely changed. This is destructive — require explicit
    // opt-in via env so a misconfigured deploy can't silently wipe prod data.
    if (process.env.MONAD_ALLOW_DESTRUCTIVE_RESET !== 'true') {
      this.logger.error(
        `v2 chain/factory changed (db=${sync.chainId}/${sync.factoryAddress} env=${targetChain}/${targetFactory}) ` +
          `but MONAD_ALLOW_DESTRUCTIVE_RESET is not 'true'. Refusing to wipe. ` +
          `Set the env var and redeploy to authorize, or fix env to match db.`,
      );
      // Throw so the listener doesn't start indexing into a mismatched chain.
      throw new Error(
        'v2 chain/factory mismatch with MONAD_ALLOW_DESTRUCTIVE_RESET disabled',
      );
    }

    this.logger.warn(
      `v2 chain/factory changed AND destructive reset opt-in is on. Wiping v2 tables.`,
    );
    await this.prisma.candleV2.deleteMany({});
    await this.prisma.tradeV2.deleteMany({});
    await this.prisma.holderV2.deleteMany({});
    await this.prisma.lotteryWinV2.deleteMany({});
    await this.prisma.claimV2.deleteMany({});
    await this.prisma.tokenV2.deleteMany({});
    await this.prisma.syncStateV2.update({
      where: { id: 1 },
      data: {
        lastBlockNumber: 0,
        chainId: targetChain,
        factoryAddress: targetFactory,
      },
    });
  }

  // ─────────────────────────────────────────
  //               FACTORY
  // ─────────────────────────────────────────

  private async subscribeFactory() {
    if (!this.factory) return;

    // `contract.on()` resolves once the underlying eth_subscribe completes.
    // Awaiting it in a try/catch means a transient subscribe failure (e.g. an
    // RPC rate-limit blip) is logged instead of surfacing as an unhandled
    // rejection that takes the whole process down.
    try {
      await this.factory.on('TokenCreated', async (...args: any[]) => {
        const event = args[args.length - 1];
        try {
          await this.handleTokenCreated(event, args);
        } catch (err) {
          this.logger.error(
            `TokenCreated handler error: ${err instanceof Error ? err.message : err}`,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        `factory TokenCreated subscribe failed: ${err instanceof Error ? err.message : err}`,
      );
    }

    // Mirror the factory emergency-pause flag so the API can serve it without a chain call.
    try {
      await this.factory.on('PausedSet', async (paused: boolean) => {
        try {
          await this.handlePausedSet(Boolean(paused));
        } catch (err) {
          this.logger.error(
            `PausedSet handler error: ${err instanceof Error ? err.message : err}`,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        `factory PausedSet subscribe failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Persist the latest factory pause state to the singleton SyncStateV2 row. */
  private async handlePausedSet(paused: boolean) {
    await this.prisma.syncStateV2.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        chainId: activeConfig.chainId,
        factoryAddress: activeConfig.factoryAddress.toLowerCase(),
        factoryPaused: paused,
      },
      update: { factoryPaused: paused },
    });
    this.logger.log(`factory paused=${paused}`);
  }

  private async handleTokenCreated(_event: any, args: any[]) {
    const [
      tokenAddress,
      creator,
      _index,
      name,
      symbol,
      imageURI,
      duration,
      k,
    ] = args;
    const tokenAddr = String(tokenAddress).toLowerCase();
    const factoryAddr = activeConfig.factoryAddress.toLowerCase();

    // Admin-deleted token: ignore its on-chain TokenCreated (live or via backfill)
    // so it is never resurrected.
    if (this.hiddenAddresses.has(tokenAddr)) return;

    const exists = await this.prisma.tokenV2.findUnique({
      where: { address: tokenAddr },
    });
    if (exists) {
      // already indexed by backfill or another call
      this.attachTokenListener(tokenAddr);
      return;
    }

    const block = await this.provider!.getBlock(_event.log?.blockNumber ?? _event.blockNumber);
    const blockTs = block?.timestamp ?? Math.floor(Date.now() / 1000);
    const dur = Number(duration);
    const slug = `v2-${tokenAddr.slice(2, 14)}`;

    await this.prisma.tokenV2.create({
      data: {
        address: tokenAddr,
        factoryAddress: factoryAddr,
        creator: String(creator).toLowerCase(),
        name: String(name),
        symbol: String(symbol),
        imageURI: String(imageURI),
        k: k.toString(),
        duration: dur,
        createdAt: blockTs,
        deathTime: blockTs + dur,
        slug,
      },
    });

    this.attachTokenListener(tokenAddr);

    // The creator's atomic initial-buy Trade event is emitted inside the SAME
    // transaction as TokenCreated. attachTokenListener() only catches future
    // events, so without an explicit backfill of the creation block (and a
    // small forward window for safety) the initial trade is lost — meaning
    // the chart, price, and volume look empty until the next buy/sell.
    const creationBlock = _event.log?.blockNumber ?? _event.blockNumber;
    if (creationBlock) {
      try {
        await this.scanTokenRange(tokenAddr, creationBlock, creationBlock);
      } catch (err) {
        this.logger.warn(
          `initial-trade backfill failed for ${tokenAddr}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    this.gateway.emitTokenCreated(tokenAddr);

    this.logger.log(`v2 token registered: ${tokenAddr} (${name})`);
  }

  // ─────────────────────────────────────────
  //              PER-TOKEN
  // ─────────────────────────────────────────

  /**
   * Register a token for live event indexing. Instead of opening 5 socket
   * subscriptions per token, we add the address to a shared set and (debounced)
   * rebuild ONE multiplexed `logs` subscription covering every tracked token
   * across every event topic. This keeps the subscribe count at O(1) instead of
   * O(5 × tokens) — the latter tripped the RPC's 50 req/s cap on boot.
   */
  private attachTokenListener(address: string) {
    if (!this.provider) return;
    const lower = address.toLowerCase();
    if (this.hiddenAddresses.has(lower)) return; // admin-deleted — stay forgotten
    if (this.tokenAddresses.has(lower)) return;
    this.tokenAddresses.add(lower);
    this.scheduleResubscribe();
  }

  // ─────────────────────────────────────────
  //         ADMIN: DELETE / RESTORE
  // ─────────────────────────────────────────

  private async loadHiddenAddresses() {
    try {
      const rows = await this.prisma.hiddenTokenV2.findMany({
        select: { address: true },
      });
      for (const r of rows) this.hiddenAddresses.add(r.address.toLowerCase());
      if (rows.length) {
        this.logger.log(`v2 indexer: ${rows.length} hidden token(s) loaded`);
      }
    } catch (err) {
      this.logger.warn(
        `loadHiddenAddresses failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Called by the admin controller right after a token is deleted from the DB.
   * Marks the address hidden (so a future bootstrap/resync won't re-create it)
   * and drops it from the live multiplexed subscription so incoming events stop
   * hitting a now-missing token row.
   */
  forgetToken(address: string) {
    const lower = address.toLowerCase();
    this.hiddenAddresses.add(lower);
    if (this.tokenAddresses.delete(lower)) {
      this.resubscribeTokenLogs().catch((err) =>
        this.logger.error(
          `forgetToken resubscribe failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }
  }

  /** Clear the hidden flag so a restore/rescan can re-index the token. */
  unhideToken(address: string) {
    this.hiddenAddresses.delete(address.toLowerCase());
  }

  /**
   * Coalesce a burst of attachTokenListener() calls (the bootstrap / resync
   * loop hits every token) into a single resubscribe so we don't churn the
   * socket subscription N times in a tight loop.
   */
  private scheduleResubscribe() {
    if (this.resubscribeTimer) return;
    this.resubscribeTimer = setTimeout(() => {
      this.resubscribeTimer = null;
      this.resubscribeTokenLogs().catch((err) =>
        this.logger.error(
          `token log resubscribe failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }, 250);
  }

  /**
   * Tear down the previous multiplexed subscription (if any) and open a fresh
   * one for the current token set — one eth_subscribe regardless of token count.
   */
  private async resubscribeTokenLogs() {
    if (!this.provider || this.tokenAddresses.size === 0) return;

    if (this.tokenLogFilter && this.tokenLogListener) {
      try {
        await this.provider.off(this.tokenLogFilter, this.tokenLogListener);
      } catch (err) {
        this.logger.warn(
          `token log unsubscribe failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    const filter = {
      address: Array.from(this.tokenAddresses),
      topics: [this.tokenEventTopics],
    };
    const listener = (log: any) => {
      this.handleTokenLog(log).catch((err) =>
        this.logger.error(
          `token log dispatch error: ${err instanceof Error ? err.message : err}`,
        ),
      );
    };

    try {
      await this.provider.on(filter, listener);
      this.tokenLogFilter = filter;
      this.tokenLogListener = listener;
      this.logger.log(
        `v2 token log subscription active for ${this.tokenAddresses.size} token(s)`,
      );
    } catch (err) {
      // Leave the handles null so a later reconnect/resync retries the rebuild.
      this.tokenLogFilter = null;
      this.tokenLogListener = null;
      this.logger.warn(
        `token log subscribe failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Decode a raw log delivered by the multiplexed subscription and route it to
   * the matching handler. The raw ethers Log carries transactionHash / index /
   * blockNumber directly, which the get*() helpers already fall back to, so the
   * handlers behave identically to the backfill path (which passes the same
   * `[...args, log]` shape).
   */
  private async handleTokenLog(log: any) {
    let parsed: ethers.LogDescription | null;
    try {
      parsed = this.tokenIface.parseLog({
        topics: Array.from(log.topics as string[]),
        data: log.data,
      });
    } catch {
      return;
    }
    if (!parsed) return;

    const tokenAddress = String(log.address).toLowerCase();
    // Ignore logs from addresses we no longer track (e.g. a stale in-flight
    // delivery right after a resubscribe narrowed the set).
    if (!this.tokenAddresses.has(tokenAddress)) return;

    const args = [...parsed.args, log];
    switch (parsed.name) {
      case 'Trade':
        await this.handleTrade(tokenAddress, args);
        break;
      case 'DeathRequested':
        await this.handleDeathRequested(tokenAddress, args);
        break;
      case 'LotterySeedReceived':
        await this.handleLotterySeedReceived(tokenAddress, args);
        break;
      case 'DeathFinalized':
        await this.handleDeathFinalized(tokenAddress, args);
        break;
      case 'Claimed':
        await this.handleClaimed(tokenAddress, args);
        break;
      case 'LotteryWeightChanged':
        await this.handleLotteryWeightChanged(tokenAddress, args);
        break;
      case 'UnclaimedSwept':
        await this.handleUnclaimedSwept(tokenAddress);
        break;
    }
  }

  // ─────────────────────────────────────────
  //              EVENT HANDLERS
  // ─────────────────────────────────────────

  private async handleTrade(tokenAddress: string, args: any[]) {
    const event = args[args.length - 1];
    const [
      trader,
      isBuy,
      tokenAmount,
      monAmount,
      protocolFee,
      creatorFee,
      newSupply,
      newPrice,
    ] = args;
    const txHash = this.getTxHash(event);
    const logIndex = this.getLogIndex(event);
    const blockNumber = this.getBlockNumber(event);
    if (!txHash || logIndex == null) return;

    const traderAddr = String(trader).toLowerCase();

    // Strict insert: if the (txHash, logIndex) is already in the table, this
    // is a replay (e.g. same event seen by both live listener and catch-up
    // backfill). Returning early prevents double-counting volume24h, double
    // candle folding, and duplicate WS emits.
    let tradeRow;
    try {
      tradeRow = await this.prisma.tradeV2.create({
        data: {
          tokenAddress,
          trader: traderAddr,
          isBuy: Boolean(isBuy),
          tokenAmount: tokenAmount.toString(),
          monAmount: monAmount.toString(),
          protocolFee: protocolFee.toString(),
          creatorFee: creatorFee.toString(),
          newSupply: newSupply.toString(),
          newPrice: newPrice.toString(),
          txHash,
          logIndex,
          blockNumber: blockNumber ?? 0,
        },
      });
    } catch (e: any) {
      // P2002 = unique constraint violation → already processed, skip.
      if (e?.code === 'P2002') return;
      throw e;
    }

    // Update holder balance via on-chain read (truth source)
    await this.refreshHolderState(tokenAddress, traderAddr);

    // Update token aggregates from chain (price, supply, pool, mcap, firstBuyPrice, volume24h)
    await this.refreshTokenAggregates(
      tokenAddress,
      newSupply as bigint,
      newPrice as bigint,
      monAmount as bigint,
      Boolean(isBuy),
    );

    // Fold trade into OHLC candles (1m..1d) and emit incremental WS updates.
    try {
      const updated = await this.candles.upsertOnTrade({
        tokenAddress,
        timestamp: tradeRow.timestamp,
        newPrice: newPrice.toString(),
        newSupply: newSupply.toString(),
        monAmount: monAmount.toString(),
        blockNumber: blockNumber ?? 0,
        logIndex,
      });
      for (const u of updated) {
        this.gateway.emitCandleUpdate(tokenAddress, u.interval, u.candle);
      }
    } catch (err) {
      this.logger.error(
        `Candle upsert failed for ${tokenAddress} tx=${txHash}: ${err instanceof Error ? err.message : err}`,
      );
    }

    this.gateway.emitTrade(tokenAddress, {
      trader: traderAddr,
      isBuy: Boolean(isBuy),
      tokenAmount: tokenAmount.toString(),
      monAmount: monAmount.toString(),
      newSupply: newSupply.toString(),
      newPrice: newPrice.toString(),
      txHash,
    });
  }

  private async handleDeathRequested(tokenAddress: string, args: any[]) {
    const event = args[args.length - 1];
    const [requestedBy, sequenceNumber, _lotteryFeePaid] = args;
    const blockNumber = this.getBlockNumber(event);
    const block = blockNumber
      ? await this.provider!.getBlock(blockNumber)
      : null;
    await this.prisma.tokenV2.update({
      where: { address: tokenAddress },
      data: {
        deathRequested: true,
        deathRequestedBy: String(requestedBy).toLowerCase(),
        deathRequestedAt: block?.timestamp ?? Math.floor(Date.now() / 1000),
      },
    });
    this.gateway.emitDeathRequested(tokenAddress, {
      requestedBy: String(requestedBy).toLowerCase(),
      sequenceNumber: String(sequenceNumber),
    });
  }

  // Randomness seed delivered by the provider. The winner draw + finalization now
  // happen in a separate finalizeLottery() transaction (decoupled from the provider
  // callback), so this is the "lottery is drawing" state — claims open only after the
  // subsequent DeathFinalized event. The keeper watches for this to trigger the draw.
  private async handleLotterySeedReceived(tokenAddress: string, args: any[]) {
    const [sequenceNumber] = args;
    await this.prisma.tokenV2.update({
      where: { address: tokenAddress },
      data: { lotterySeedReady: true },
    });
    this.gateway.emitLotterySeedReceived(tokenAddress, {
      sequenceNumber: String(sequenceNumber),
    });
  }

  // Unclaimed pro-rata/lottery funds were swept to treasury after the claim deadline.
  // The claim window is now closed on-chain (claim() reverts), so reflect it in the DB.
  private async handleUnclaimedSwept(tokenAddress: string) {
    await this.prisma.tokenV2.update({
      where: { address: tokenAddress },
      data: { swept: true },
    });
  }

  private async handleDeathFinalized(tokenAddress: string, args: any[]) {
    const event = args[args.length - 1];
    const [proRataPool, lotteryPool, winners] = args;
    const blockNumber = this.getBlockNumber(event);
    const block = blockNumber
      ? await this.provider!.getBlock(blockNumber)
      : null;

    const winnersArr = Array.from(winners as any[]).map((w) =>
      String(w).toLowerCase(),
    );

    await this.prisma.tokenV2.update({
      where: { address: tokenAddress },
      data: {
        deathFinalized: true,
        deathFinalizedAt: block?.timestamp ?? Math.floor(Date.now() / 1000),
        proRataPool: proRataPool.toString(),
        lotteryPool: lotteryPool.toString(),
        lotteryWinners: winnersArr as any,
      },
    });

    // Record lottery wins — amount = each winner's share (pool / actual winner count)
    const txHash = this.getTxHash(event) ?? '';
    const realWinners = winnersArr.filter(w => w !== '0x0000000000000000000000000000000000000000');
    const perWinner = realWinners.length > 0
      ? (BigInt(lotteryPool.toString()) / BigInt(realWinners.length)).toString()
      : '0';
    for (const winner of realWinners) {
      await this.prisma.lotteryWinV2
        .create({
          data: {
            tokenAddress,
            winner,
            amount: perWinner,
            txHash,
          },
        })
        .catch(() => {});
    }

    this.gateway.emitDeathFinalized(tokenAddress, {
      proRataPool: proRataPool.toString(),
      lotteryPool: lotteryPool.toString(),
      winners: winnersArr,
    });
  }

  private async handleClaimed(tokenAddress: string, args: any[]) {
    const event = args[args.length - 1];
    const [holder, proRataAmount, lotteryAmount] = args;
    const txHash = this.getTxHash(event);
    if (!txHash) return;
    await this.prisma.claimV2.upsert({
      where: { txHash },
      create: {
        tokenAddress,
        holder: String(holder).toLowerCase(),
        proRataAmount: proRataAmount.toString(),
        lotteryAmount: lotteryAmount.toString(),
        txHash,
      },
      update: {},
    });
  }

  private async handleLotteryWeightChanged(tokenAddress: string, args: any[]) {
    const [holder, newWeight, newTotalWeight] = args;
    const holderAddr = String(holder).toLowerCase();
    await this.prisma.holderV2.upsert({
      where: { tokenAddress_address: { tokenAddress, address: holderAddr } },
      create: {
        tokenAddress,
        address: holderAddr,
        balance: '0', // will be refreshed by Trade handler
        lotteryWeight: newWeight.toString(),
      },
      update: { lotteryWeight: newWeight.toString() },
    });
    await this.prisma.tokenV2.update({
      where: { address: tokenAddress },
      data: { totalLotteryWeight: newTotalWeight.toString() },
    });
  }

  // ─────────────────────────────────────────
  //              REFRESHERS
  // ─────────────────────────────────────────

  private async refreshHolderState(tokenAddress: string, holderAddress: string) {
    if (!this.provider) return;
    try {
      const tokenContract = new ethers.Contract(
        tokenAddress,
        CLAC_TOKEN_V2_ABI,
        this.provider,
      );
      const balance: bigint = await tokenContract.balances(holderAddress);
      await this.prisma.holderV2.upsert({
        where: {
          tokenAddress_address: { tokenAddress, address: holderAddress },
        },
        create: {
          tokenAddress,
          address: holderAddress,
          balance: balance.toString(),
        },
        update: { balance: balance.toString() },
      });

      // If balance is 0, optionally remove? Keep for history.
      const totalHolders: bigint = await tokenContract.totalHolders();
      await this.prisma.tokenV2.update({
        where: { address: tokenAddress },
        data: { totalHolders: Number(totalHolders) },
      });
    } catch (err) {
      this.logger.warn(
        `refreshHolderState ${tokenAddress}/${holderAddress}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  private async refreshTokenAggregates(
    tokenAddress: string,
    newSupply: bigint,
    newPrice: bigint,
    monAmount: bigint,
    isBuy: boolean,
  ) {
    try {
      const tokenContract = new ethers.Contract(
        tokenAddress,
        CLAC_TOKEN_V2_ABI,
        this.provider!,
      );
      const poolBalance: bigint = await tokenContract.poolBalance();

      // marketCap = supply * price / 1e18, then wei → MON for Float storage
      const marketCapWei = (newSupply * newPrice) / WEI_PER_ETHER;
      const marketCap = Number(marketCapWei) / 1e18;

      // firstBuyPrice: only set on first buy event when still unset
      const existing = await this.prisma.tokenV2.findUnique({
        where: { address: tokenAddress },
        select: { firstBuyPrice: true },
      });
      const shouldSetFirstBuy =
        isBuy && (!existing?.firstBuyPrice || existing.firstBuyPrice === '0');

      // Volume increment (cron will overwrite with authoritative 24h window every 5min)
      const monAmountFloat = Number(monAmount) / 1e18;

      await this.prisma.tokenV2.update({
        where: { address: tokenAddress },
        data: {
          virtualSupply: newSupply.toString(),
          currentPrice: newPrice.toString(),
          poolBalance: poolBalance.toString(),
          marketCap,
          ...(shouldSetFirstBuy ? { firstBuyPrice: newPrice.toString() } : {}),
          volume24h: { increment: monAmountFloat },
        },
      });
    } catch (err) {
      this.logger.warn(
        `refreshTokenAggregates ${tokenAddress}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // ─────────────────────────────────────────
  //         VOLUME 24H ROLLING WINDOW
  // ─────────────────────────────────────────

  /**
   * Recalculate volume24h from the trades table for every token of the active
   * factory. Source of truth: TradeV2 rows in the last 24h window.
   * Per-trade increment in refreshTokenAggregates keeps UI live between ticks.
   */
  @Interval(5 * 60 * 1000)
  async recalculateVolumes24h() {
    if (!activeConfig.factoryAddress) return;
    const factoryAddr = activeConfig.factoryAddress.toLowerCase();
    const cutoff = new Date(Date.now() - VOLUME_WINDOW_MS);

    let tokens: { address: string }[];
    try {
      tokens = await this.prisma.tokenV2.findMany({
        where: { factoryAddress: factoryAddr },
        select: { address: true },
      });
    } catch (err) {
      this.logger.warn(
        `volume24h recalc: token list failed: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    for (const t of tokens) {
      try {
        // 24h volume from raw trade rows in the rolling window.
        const trades = await this.prisma.tradeV2.findMany({
          where: { tokenAddress: t.address, timestamp: { gte: cutoff } },
          select: { monAmount: true },
        });

        let totalWei = 0n;
        for (const tr of trades) {
          try {
            totalWei += BigInt(tr.monAmount);
          } catch {
            // skip malformed row
          }
        }
        const volumeMon = Number(totalWei) / 1e18;

        // 24h price change: (current - price24hAgo) / price24hAgo * 100.
        // "price24hAgo" = the newPrice of the most recent trade strictly older
        // than the cutoff. For tokens younger than 24h (no trade before cutoff),
        // fall back to firstBuyPrice so the metric shows the since-launch change.
        const [lastBefore, tokenRow] = await Promise.all([
          this.prisma.tradeV2.findFirst({
            where: { tokenAddress: t.address, timestamp: { lt: cutoff } },
            orderBy: { timestamp: 'desc' },
            select: { newPrice: true },
          }),
          this.prisma.tokenV2.findUnique({
            where: { address: t.address },
            select: { currentPrice: true, firstBuyPrice: true },
          }),
        ]);

        let change24h = 0;
        const pastPriceStr =
          lastBefore?.newPrice ?? tokenRow?.firstBuyPrice ?? null;
        const currentPriceStr = tokenRow?.currentPrice;
        if (
          pastPriceStr &&
          pastPriceStr !== '0' &&
          currentPriceStr &&
          currentPriceStr !== '0'
        ) {
          try {
            const past = BigInt(pastPriceStr);
            const now = BigInt(currentPriceStr);
            if (past > 0n) {
              // Multiply before divide to retain precision; result is in basis-points * 100.
              const bps = Number(((now - past) * 10000n) / past);
              change24h = bps / 100;
            }
          } catch {
            // malformed numeric string — leave change24h at 0
          }
        }

        await this.prisma.tokenV2.update({
          where: { address: t.address },
          data: { volume24h: volumeMon, change24h },
        });
      } catch (err) {
        this.logger.warn(
          `volume24h recalc ${t.address}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  // ─────────────────────────────────────────
  //              RECOVERY (admin)
  // ─────────────────────────────────────────

  /**
   * Re-discover all on-chain tokens from the factory and backfill events
   * starting at `fromBlock`. Idempotent: existing token rows are upserted,
   * existing trades are skipped via the (txHash, logIndex) unique constraint.
   *
   * Use this after a DB wipe / migration / chain re-org to rebuild the
   * indexer state from chain truth without restarting the process.
   */
  async triggerFullResync(fromBlock?: number): Promise<{
    discovered: number;
    fromBlock: number;
    toBlock: number;
  }> {
    if (!this.factory || !this.provider) {
      throw new Error('Indexer not connected (factory/provider missing)');
    }

    const head = await this.provider.getBlockNumber();
    const safeHead = Math.max(0, head - this.finalityBlocks);
    const from = fromBlock != null ? Math.max(0, fromBlock) : 0;

    // Re-discover tokens from factory.getAllTokens (chain is truth)
    const known: string[] = (await this.factory.getAllTokens()).map(
      (a: string) => a.toLowerCase(),
    );
    this.logger.log(
      `Resync: ${known.length} tokens on-chain. Backfilling events ${from} → ${safeHead}.`,
    );

    for (const addr of known) {
      if (this.hiddenAddresses.has(addr)) continue; // admin-deleted — skip
      const row = await this.prisma.tokenV2.findUnique({
        where: { address: addr },
      });
      if (!row) await this.indexTokenFromChain(addr);
      this.attachTokenListener(addr);
    }

    // Per-token event backfill across the requested window.
    for (const addr of known) {
      if (this.hiddenAddresses.has(addr)) continue; // admin-deleted — skip
      try {
        await this.scanTokenRange(addr, from, safeHead);
      } catch (err) {
        this.logger.warn(
          `Resync scan ${addr} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    // Move sync watermark forward.
    await this.prisma.syncStateV2.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        lastBlockNumber: safeHead,
        chainId: activeConfig.chainId,
        factoryAddress: activeConfig.factoryAddress.toLowerCase(),
      },
      update: { lastBlockNumber: safeHead },
    });

    return { discovered: known.length, fromBlock: from, toBlock: safeHead };
  }

  /**
   * Rescan a single token's events across a block window. Useful for fixing
   * a specific token that has missing trades (e.g. initial-buy backfill bug
   * on tokens created before the fix).
   */
  async triggerTokenRescan(
    tokenAddress: string,
    fromBlock: number,
    toBlock?: number,
  ): Promise<{ tokenAddress: string; fromBlock: number; toBlock: number }> {
    if (!this.provider) throw new Error('Indexer not connected');
    const head = await this.provider.getBlockNumber();
    const safeHead = Math.max(0, head - this.finalityBlocks);
    const to = toBlock != null ? Math.min(toBlock, safeHead) : safeHead;
    const lower = tokenAddress.toLowerCase();

    const row = await this.prisma.tokenV2.findUnique({ where: { address: lower } });
    if (!row) await this.indexTokenFromChain(lower);
    this.attachTokenListener(lower);

    await this.scanTokenRange(lower, Math.max(0, fromBlock), to);
    return { tokenAddress: lower, fromBlock: Math.max(0, fromBlock), toBlock: to };
  }

  // ─────────────────────────────────────────
  //              BOOTSTRAP / BACKFILL
  // ─────────────────────────────────────────

  private async bootstrap() {
    if (!this.factory) return;
    const known: string[] = (await this.factory.getAllTokens()).map(
      (a: string) => a.toLowerCase(),
    );
    this.logger.log(`v2 bootstrap: ${known.length} tokens registered on-chain`);

    for (const addr of known) {
      if (this.hiddenAddresses.has(addr)) continue; // admin-deleted — don't re-create
      // Ensure DB row exists for each
      const row = await this.prisma.tokenV2.findUnique({
        where: { address: addr },
      });
      if (!row) {
        await this.indexTokenFromChain(addr);
      }
      this.attachTokenListener(addr);
    }

    await this.backfillEvents();
  }

  private async indexTokenFromChain(address: string) {
    const c = new ethers.Contract(address, CLAC_TOKEN_V2_ABI, this.provider!);
    const [
      name,
      symbol,
      imageURI,
      creator,
      k,
      createdAt,
      deathTime,
      virtualSupply,
      poolBalance,
    ] = await Promise.all([
      c.name(),
      c.symbol(),
      c.imageURI(),
      c.creator(),
      c.k(),
      c.createdAt(),
      c.deathTime(),
      c.virtualSupply(),
      c.poolBalance(),
    ]);
    const factoryAddr = activeConfig.factoryAddress.toLowerCase();
    const slug = `v2-${address.toLowerCase().slice(2, 14)}`;

    await this.prisma.tokenV2.upsert({
      where: { address: address.toLowerCase() },
      create: {
        address: address.toLowerCase(),
        factoryAddress: factoryAddr,
        creator: String(creator).toLowerCase(),
        name: String(name),
        symbol: String(symbol),
        imageURI: String(imageURI),
        k: k.toString(),
        duration: Number(deathTime) - Number(createdAt),
        createdAt: Number(createdAt),
        deathTime: Number(deathTime),
        virtualSupply: virtualSupply.toString(),
        poolBalance: poolBalance.toString(),
        slug,
      },
      update: {
        virtualSupply: virtualSupply.toString(),
        poolBalance: poolBalance.toString(),
      },
    });
  }

  private async backfillEvents() {
    if (!this.provider) return;

    const head = await this.provider.getBlockNumber();
    const safeHead = Math.max(0, head - this.finalityBlocks);

    const sync = await this.prisma.syncStateV2.findUnique({ where: { id: 1 } });
    let from =
      sync && sync.lastBlockNumber > 0
        ? Math.max(0, sync.lastBlockNumber - this.replayBlocks)
        : Math.max(0, safeHead - this.initialBackfillBlocks);

    if (from > safeHead) return;

    this.logger.log(
      `v2 backfill: blocks ${from} → ${safeHead} (range ${safeHead - from})`,
    );

    // Pull factory.TokenCreated logs first (so we know all tokens)
    await this.scanFactoryRange(from, safeHead);

    // Then pull each token's events
    const allTokens = await this.prisma.tokenV2.findMany({
      select: { address: true },
    });
    for (const t of allTokens) {
      await this.scanTokenRange(t.address, from, safeHead);
    }

    await this.prisma.syncStateV2.upsert({
      where: { id: 1 },
      create: {
        id: 1,
        lastBlockNumber: safeHead,
        chainId: activeConfig.chainId,
        factoryAddress: activeConfig.factoryAddress.toLowerCase(),
      },
      update: { lastBlockNumber: safeHead },
    });
    this.logger.log(`v2 backfill complete up to ${safeHead}`);
  }

  private async scanFactoryRange(from: number, to: number) {
    if (!this.factory) return;
    const filter = this.factory.filters.TokenCreated();
    const pausedFilter = this.factory.filters.PausedSet();
    await this.iterateRange(from, to, async (chunkFrom, chunkTo) => {
      const events: any[] = await this.factory!.queryFilter(
        filter,
        chunkFrom,
        chunkTo,
      );
      for (const ev of events) {
        try {
          await this.handleTokenCreated(ev, [...ev.args!, ev]);
        } catch (err) {
          this.logger.warn(
            `factory backfill: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // Apply the latest PausedSet in this chunk (ascending → last one wins).
      try {
        const pausedEvents: any[] = await this.factory!.queryFilter(
          pausedFilter,
          chunkFrom,
          chunkTo,
        );
        if (pausedEvents.length > 0) {
          const last = pausedEvents[pausedEvents.length - 1];
          await this.handlePausedSet(Boolean(last.args?.[0]));
        }
      } catch (err) {
        this.logger.warn(
          `factory paused backfill: ${err instanceof Error ? err.message : err}`,
        );
      }
    });
  }

  private async scanTokenRange(tokenAddress: string, from: number, to: number) {
    if (!this.provider) return;
    const c = new ethers.Contract(
      tokenAddress,
      CLAC_TOKEN_V2_ABI,
      this.provider,
    );

    await this.iterateRange(from, to, async (chunkFrom, chunkTo) => {
      // Pull all per-token events in one queryFilter call per type
      const eventTypes = [
        'Trade',
        'DeathRequested',
        'DeathFinalized',
        'Claimed',
        'LotteryWeightChanged',
      ];
      for (const ev of eventTypes) {
        try {
          const logs: any[] = await c.queryFilter(
            c.filters[ev]() as any,
            chunkFrom,
            chunkTo,
          );
          for (const log of logs) {
            const args = [...log.args!, log];
            try {
              if (ev === 'Trade') await this.handleTrade(tokenAddress, args);
              else if (ev === 'DeathRequested')
                await this.handleDeathRequested(tokenAddress, args);
              else if (ev === 'DeathFinalized')
                await this.handleDeathFinalized(tokenAddress, args);
              else if (ev === 'Claimed')
                await this.handleClaimed(tokenAddress, args);
              else if (ev === 'LotteryWeightChanged')
                await this.handleLotteryWeightChanged(tokenAddress, args);
            } catch (err) {
              this.logger.warn(
                `backfill ${ev} ${tokenAddress}: ${err instanceof Error ? err.message : err}`,
              );
            }
          }
        } catch (err) {
          this.logger.warn(
            `queryFilter ${ev} ${tokenAddress}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    });
  }

  private async iterateRange(
    from: number,
    to: number,
    fn: (a: number, b: number) => Promise<void>,
  ) {
    let cursor = from;
    while (cursor <= to) {
      const end = Math.min(to, cursor + this.maxLogRange - 1);
      try {
        await fn(cursor, end);
      } catch (err) {
        this.logger.warn(
          `range fetch ${cursor}-${end} failed: ${err instanceof Error ? err.message : err}`,
        );
      }
      cursor = end + 1;
    }
  }

  // ─────────────────────────────────────────
  //              HELPERS
  // ─────────────────────────────────────────

  private getTxHash(event: any): string | null {
    return event?.log?.transactionHash ?? event?.transactionHash ?? null;
  }

  private getLogIndex(event: any): number | null {
    const i = event?.log?.index ?? event?.index ?? event?.log?.logIndex;
    return typeof i === 'number' ? i : null;
  }

  private getBlockNumber(event: any): number | null {
    return event?.log?.blockNumber ?? event?.blockNumber ?? null;
  }
}
