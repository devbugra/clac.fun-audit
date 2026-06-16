import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

export type CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export const INTERVAL_SECONDS: Record<CandleInterval, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

export const ALL_INTERVALS: CandleInterval[] = [
  '1m',
  '5m',
  '15m',
  '1h',
  '4h',
  '1d',
];

export interface CandleRow {
  bucketStart: number;
  priceOpen: string;
  priceHigh: string;
  priceLow: string;
  priceClose: string;
  supplyOpen: string;
  supplyHigh: string;
  supplyLow: string;
  supplyClose: string;
  volumeMon: string;
  tradeCount: number;
}

export interface UpsertedCandle {
  interval: CandleInterval;
  candle: CandleRow;
}

@Injectable()
export class CandlesV2Service {
  private readonly logger = new Logger(CandlesV2Service.name);
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Fold a single trade into all 6 interval buckets.
   * Caller MUST guarantee this trade hasn't been folded in before
   * (rely on TradeV2 unique constraint: txHash + logIndex).
   */
  async upsertOnTrade(args: {
    tokenAddress: string;
    timestamp: Date | number;
    newPrice: string;
    newSupply: string;
    monAmount: string;
    blockNumber: number;
    logIndex: number;
  }): Promise<UpsertedCandle[]> {
    const ts =
      typeof args.timestamp === 'number'
        ? args.timestamp
        : Math.floor(args.timestamp.getTime() / 1000);
    const tokenAddress = args.tokenAddress.toLowerCase();

    const out: UpsertedCandle[] = [];
    for (const interval of ALL_INTERVALS) {
      const sec = INTERVAL_SECONDS[interval];
      const bucketStart = Math.floor(ts / sec) * sec;
      try {
        const row = await this.upsertOne({
          tokenAddress,
          interval,
          bucketStart,
          price: args.newPrice,
          supply: args.newSupply,
          mon: args.monAmount,
          block: args.blockNumber,
          logIndex: args.logIndex,
        });
        if (row) out.push({ interval, candle: row });
      } catch (err) {
        this.logger.error(
          `upsertOne failed for ${tokenAddress} ${interval} ${bucketStart}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
    return out;
  }

  private async upsertOne(p: {
    tokenAddress: string;
    interval: CandleInterval;
    bucketStart: number;
    price: string;
    supply: string;
    mon: string;
    block: number;
    logIndex: number;
  }): Promise<CandleRow | null> {
    // Chain-linked OHLC: each bucket's open is the previous bucket's close
    // (not the first trade's price in this bucket). This makes single-trade
    // buckets render with a visible body — the standard DEX chart convention
    // used by DEXScreener, Birdeye, GeckoTerminal, pump.fun, etc.
    //
    // Look up the most recent prior candle for this (token, interval) so we
    // can seed open from its close. First trade ever ⇒ no prior ⇒ open = price.
    const prev = await this.prisma.candleV2.findFirst({
      where: {
        tokenAddress: p.tokenAddress,
        interval: p.interval,
        bucketStart: { lt: p.bucketStart },
      },
      orderBy: { bucketStart: 'desc' },
      select: { priceClose: true, supplyClose: true },
    });
    const prevPriceClose = prev?.priceClose ?? p.price;
    const prevSupplyClose = prev?.supplyClose ?? p.supply;

    // Conditional column updates require raw SQL — Prisma's typed upsert
    // can't express GREATEST/LEAST or watermark-gated close swaps.
    const rows = await this.prisma.$queryRaw<any[]>`
      INSERT INTO "CandleV2" (
        "tokenAddress", "interval", "bucketStart",
        "priceOpen", "priceHigh", "priceLow", "priceClose",
        "supplyOpen", "supplyHigh", "supplyLow", "supplyClose",
        "volumeMon", "tradeCount",
        "firstBlock", "firstLogIndex", "lastBlock", "lastLogIndex"
      ) VALUES (
        ${p.tokenAddress}, ${p.interval}, ${p.bucketStart},
        ${prevPriceClose},
        GREATEST(CAST(${prevPriceClose}  AS NUMERIC), CAST(${p.price}  AS NUMERIC))::TEXT,
        LEAST   (CAST(${prevPriceClose}  AS NUMERIC), CAST(${p.price}  AS NUMERIC))::TEXT,
        ${p.price},
        ${prevSupplyClose},
        GREATEST(CAST(${prevSupplyClose} AS NUMERIC), CAST(${p.supply} AS NUMERIC))::TEXT,
        LEAST   (CAST(${prevSupplyClose} AS NUMERIC), CAST(${p.supply} AS NUMERIC))::TEXT,
        ${p.supply},
        ${p.mon}, 1,
        ${p.block}, ${p.logIndex}, ${p.block}, ${p.logIndex}
      )
      ON CONFLICT ("tokenAddress", "interval", "bucketStart") DO UPDATE SET
        -- Open is FIXED at bucket creation (= prior bucket's close). Do not
        -- update it; catch-up trades arriving late don't break the chain.
        "priceHigh"  = GREATEST(CAST("CandleV2"."priceHigh"  AS NUMERIC), CAST(${p.price}  AS NUMERIC))::TEXT,
        "priceLow"   = LEAST   (CAST("CandleV2"."priceLow"   AS NUMERIC), CAST(${p.price}  AS NUMERIC))::TEXT,
        "supplyHigh" = GREATEST(CAST("CandleV2"."supplyHigh" AS NUMERIC), CAST(${p.supply} AS NUMERIC))::TEXT,
        "supplyLow"  = LEAST   (CAST("CandleV2"."supplyLow"  AS NUMERIC), CAST(${p.supply} AS NUMERIC))::TEXT,
        "priceClose" = CASE WHEN (${p.block} > "CandleV2"."lastBlock") OR
                                 (${p.block} = "CandleV2"."lastBlock" AND ${p.logIndex} > "CandleV2"."lastLogIndex")
                            THEN ${p.price}  ELSE "CandleV2"."priceClose"  END,
        "supplyClose"= CASE WHEN (${p.block} > "CandleV2"."lastBlock") OR
                                 (${p.block} = "CandleV2"."lastBlock" AND ${p.logIndex} > "CandleV2"."lastLogIndex")
                            THEN ${p.supply} ELSE "CandleV2"."supplyClose" END,
        "lastLogIndex" = CASE WHEN (${p.block} > "CandleV2"."lastBlock") OR
                                   (${p.block} = "CandleV2"."lastBlock" AND ${p.logIndex} > "CandleV2"."lastLogIndex")
                              THEN ${p.logIndex} ELSE "CandleV2"."lastLogIndex" END,
        "lastBlock"  = CASE WHEN (${p.block} > "CandleV2"."lastBlock") OR
                                 (${p.block} = "CandleV2"."lastBlock" AND ${p.logIndex} > "CandleV2"."lastLogIndex")
                            THEN ${p.block} ELSE "CandleV2"."lastBlock" END,
        "firstLogIndex" = CASE WHEN (${p.block} < "CandleV2"."firstBlock") OR
                                    (${p.block} = "CandleV2"."firstBlock" AND ${p.logIndex} < "CandleV2"."firstLogIndex")
                               THEN ${p.logIndex} ELSE "CandleV2"."firstLogIndex" END,
        "firstBlock" = CASE WHEN (${p.block} < "CandleV2"."firstBlock") OR
                                 (${p.block} = "CandleV2"."firstBlock" AND ${p.logIndex} < "CandleV2"."firstLogIndex")
                            THEN ${p.block} ELSE "CandleV2"."firstBlock" END,
        "volumeMon"  = (CAST("CandleV2"."volumeMon" AS NUMERIC) + CAST(${p.mon} AS NUMERIC))::TEXT,
        "tradeCount" = "CandleV2"."tradeCount" + 1
      RETURNING
        "bucketStart", "priceOpen", "priceHigh", "priceLow", "priceClose",
        "supplyOpen", "supplyHigh", "supplyLow", "supplyClose",
        "volumeMon", "tradeCount"
    `;
    if (!rows || rows.length === 0) return null;
    const r = rows[0];
    return {
      bucketStart: Number(r.bucketStart),
      priceOpen: String(r.priceOpen),
      priceHigh: String(r.priceHigh),
      priceLow: String(r.priceLow),
      priceClose: String(r.priceClose),
      supplyOpen: String(r.supplyOpen),
      supplyHigh: String(r.supplyHigh),
      supplyLow: String(r.supplyLow),
      supplyClose: String(r.supplyClose),
      volumeMon: String(r.volumeMon),
      tradeCount: Number(r.tradeCount),
    };
  }

  /**
   * Read candles with forward-fill of empty buckets.
   * Returns up to `limit` buckets ending at `endTime` (default: now).
   * Empty buckets are filled with flat candles carrying the prior close.
   * Returns [] if the token has no candles in or before the window.
   */
  async readCandles(
    tokenAddress: string,
    interval: CandleInterval,
    opts?: { endTime?: number; limit?: number },
  ): Promise<CandleRow[]> {
    const sec = INTERVAL_SECONDS[interval];
    if (!sec) throw new Error(`Invalid interval: ${interval}`);
    const limit = Math.min(Math.max(opts?.limit ?? 300, 1), 1000);
    const endTime = opts?.endTime ?? Math.floor(Date.now() / 1000);
    const endBucket = Math.floor(endTime / sec) * sec;
    const startBucket = endBucket - (limit - 1) * sec;
    const lower = tokenAddress.toLowerCase();

    const inRange = await this.prisma.candleV2.findMany({
      where: {
        tokenAddress: lower,
        interval,
        bucketStart: { gte: startBucket, lte: endBucket },
      },
      orderBy: { bucketStart: 'asc' },
    });

    // Determine carry-forward seed for the very start of the window.
    let seedClose: string | null = null;
    let seedSupplyClose: string | null = null;
    if (inRange.length === 0 || inRange[0].bucketStart > startBucket) {
      const before = await this.prisma.candleV2.findFirst({
        where: {
          tokenAddress: lower,
          interval,
          bucketStart: { lt: startBucket },
        },
        orderBy: { bucketStart: 'desc' },
      });
      if (before) {
        seedClose = before.priceClose;
        seedSupplyClose = before.supplyClose;
      }
    }

    if (inRange.length === 0 && seedClose === null) return [];

    const map = new Map<number, (typeof inRange)[number]>();
    for (const c of inRange) map.set(c.bucketStart, c);

    // Effective start: don't emit candles before the token has any data.
    let effectiveStart = startBucket;
    if (seedClose === null && inRange.length > 0) {
      effectiveStart = inRange[0].bucketStart;
    }

    const out: CandleRow[] = [];
    let lastClose =
      seedClose ?? (inRange[0]?.priceClose as string | undefined) ?? '0';
    let lastSupplyClose =
      seedSupplyClose ??
      (inRange[0]?.supplyClose as string | undefined) ??
      '0';

    for (let b = effectiveStart; b <= endBucket; b += sec) {
      const r = map.get(b);
      if (r) {
        out.push({
          bucketStart: r.bucketStart,
          priceOpen: r.priceOpen,
          priceHigh: r.priceHigh,
          priceLow: r.priceLow,
          priceClose: r.priceClose,
          supplyOpen: r.supplyOpen,
          supplyHigh: r.supplyHigh,
          supplyLow: r.supplyLow,
          supplyClose: r.supplyClose,
          volumeMon: r.volumeMon,
          tradeCount: r.tradeCount,
        });
        lastClose = r.priceClose;
        lastSupplyClose = r.supplyClose;
      } else {
        out.push({
          bucketStart: b,
          priceOpen: lastClose,
          priceHigh: lastClose,
          priceLow: lastClose,
          priceClose: lastClose,
          supplyOpen: lastSupplyClose,
          supplyHigh: lastSupplyClose,
          supplyLow: lastSupplyClose,
          supplyClose: lastSupplyClose,
          volumeMon: '0',
          tradeCount: 0,
        });
      }
    }
    return out;
  }

  /**
   * Recompute a single bucket from raw trades. Use for reorg recovery
   * or to repair an inconsistent candle.
   */
  async recomputeBucket(
    tokenAddress: string,
    interval: CandleInterval,
    bucketStart: number,
  ): Promise<CandleRow | null> {
    const sec = INTERVAL_SECONDS[interval];
    const endTs = bucketStart + sec;
    const lower = tokenAddress.toLowerCase();

    const trades = await this.prisma.tradeV2.findMany({
      where: {
        tokenAddress: lower,
        timestamp: {
          gte: new Date(bucketStart * 1000),
          lt: new Date(endTs * 1000),
        },
      },
      orderBy: [{ blockNumber: 'asc' }, { logIndex: 'asc' }],
    });

    await this.prisma.candleV2
      .delete({
        where: {
          tokenAddress_interval_bucketStart: {
            tokenAddress: lower,
            interval,
            bucketStart,
          },
        },
      })
      .catch(() => undefined);

    if (trades.length === 0) return null;

    let last: CandleRow | null = null;
    for (const t of trades) {
      last = await this.upsertOne({
        tokenAddress: lower,
        interval,
        bucketStart,
        price: t.newPrice,
        supply: t.newSupply,
        mon: t.monAmount,
        block: t.blockNumber,
        logIndex: t.logIndex,
      });
    }
    return last;
  }

  /**
   * Rebuild ALL candles for a token from trades.
   * Used during migration to backfill historic data and as a recovery
   * tool if the candle table gets out of sync with trades.
   */
  async backfillToken(tokenAddress: string): Promise<number> {
    const lower = tokenAddress.toLowerCase();
    await this.prisma.candleV2.deleteMany({ where: { tokenAddress: lower } });

    const trades = await this.prisma.tradeV2.findMany({
      where: { tokenAddress: lower },
      orderBy: [{ blockNumber: 'asc' }, { logIndex: 'asc' }],
    });

    let count = 0;
    for (const t of trades) {
      const ts = Math.floor(t.timestamp.getTime() / 1000);
      for (const interval of ALL_INTERVALS) {
        const sec = INTERVAL_SECONDS[interval];
        const bucketStart = Math.floor(ts / sec) * sec;
        await this.upsertOne({
          tokenAddress: lower,
          interval,
          bucketStart,
          price: t.newPrice,
          supply: t.newSupply,
          mon: t.monAmount,
          block: t.blockNumber,
          logIndex: t.logIndex,
        });
      }
      count++;
    }
    this.logger.log(`Backfilled ${count} trades for ${lower}`);
    return count;
  }
}
