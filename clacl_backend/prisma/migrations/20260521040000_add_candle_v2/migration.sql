-- CandleV2: materialized OHLC per (tokenAddress, interval, bucketStart)
CREATE TABLE "CandleV2" (
    "tokenAddress"   TEXT    NOT NULL,
    "interval"       TEXT    NOT NULL,
    "bucketStart"    INTEGER NOT NULL,

    "priceOpen"      TEXT    NOT NULL,
    "priceHigh"      TEXT    NOT NULL,
    "priceLow"       TEXT    NOT NULL,
    "priceClose"     TEXT    NOT NULL,
    "supplyOpen"     TEXT    NOT NULL,
    "supplyHigh"     TEXT    NOT NULL,
    "supplyLow"      TEXT    NOT NULL,
    "supplyClose"    TEXT    NOT NULL,
    "volumeMon"      TEXT    NOT NULL DEFAULT '0',
    "tradeCount"     INTEGER NOT NULL DEFAULT 0,

    "firstBlock"     INTEGER NOT NULL,
    "firstLogIndex"  INTEGER NOT NULL,
    "lastBlock"      INTEGER NOT NULL,
    "lastLogIndex"   INTEGER NOT NULL,

    CONSTRAINT "CandleV2_pkey" PRIMARY KEY ("tokenAddress", "interval", "bucketStart")
);

CREATE INDEX "CandleV2_tokenAddress_interval_bucketStart_idx"
    ON "CandleV2"("tokenAddress", "interval", "bucketStart" DESC);

ALTER TABLE "CandleV2" ADD CONSTRAINT "CandleV2_tokenAddress_fkey"
    FOREIGN KEY ("tokenAddress") REFERENCES "TokenV2"("address")
    ON DELETE RESTRICT ON UPDATE CASCADE;
