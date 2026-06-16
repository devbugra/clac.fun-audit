/* eslint-disable no-console */
/**
 * Backfill CandleV2 from existing TradeV2 rows for every token.
 *
 * Usage:
 *   pnpm exec ts-node scripts/backfill-candles.ts             # all tokens
 *   pnpm exec ts-node scripts/backfill-candles.ts <address>   # single token
 *
 * Idempotent: deletes existing candles for each processed token before
 * rebuilding. Safe to re-run after a schema migration or if candles drift
 * out of sync with trades.
 */
import { PrismaClient } from '@prisma/client';
import {
  ALL_INTERVALS,
  CandleInterval,
  INTERVAL_SECONDS,
} from '../src/blockchain-v2/candles-v2.service';

const prisma = new PrismaClient();

async function upsertOne(p: {
  tokenAddress: string;
  interval: CandleInterval;
  bucketStart: number;
  price: string;
  supply: string;
  mon: string;
  block: number;
  logIndex: number;
}): Promise<void> {
  // Chain-linked OHLC: open = previous bucket's close. See candles-v2.service.ts
  // for the rationale (DEX chart convention).
  const prev = await prisma.candleV2.findFirst({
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

  await prisma.$executeRaw`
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
  `;
}

async function backfillToken(tokenAddress: string): Promise<number> {
  const lower = tokenAddress.toLowerCase();
  await prisma.candleV2.deleteMany({ where: { tokenAddress: lower } });

  const trades = await prisma.tradeV2.findMany({
    where: { tokenAddress: lower },
    orderBy: [{ blockNumber: 'asc' }, { logIndex: 'asc' }],
  });

  for (const t of trades) {
    const ts = Math.floor(t.timestamp.getTime() / 1000);
    for (const interval of ALL_INTERVALS) {
      const sec = INTERVAL_SECONDS[interval];
      const bucketStart = Math.floor(ts / sec) * sec;
      await upsertOne({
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
  }
  return trades.length;
}

async function main() {
  const target = process.argv[2];
  const tokens = target
    ? [{ address: target.toLowerCase() }]
    : await prisma.tokenV2.findMany({ select: { address: true } });

  console.log(`Backfilling candles for ${tokens.length} token(s)...`);
  let totalTrades = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const n = await backfillToken(t.address);
    totalTrades += n;
    console.log(
      `[${i + 1}/${tokens.length}] ${t.address}: ${n} trades folded`,
    );
  }
  console.log(`\nDone. ${totalTrades} trades across ${tokens.length} tokens.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
