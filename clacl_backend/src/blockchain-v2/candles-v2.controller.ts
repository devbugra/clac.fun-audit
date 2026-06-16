import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import {
  ALL_INTERVALS,
  CandleInterval,
  CandlesV2Service,
} from './candles-v2.service';

function parseInterval(raw: string | undefined): CandleInterval {
  const v = (raw ?? '1m') as CandleInterval;
  if (!ALL_INTERVALS.includes(v)) {
    throw new BadRequestException(
      `Invalid interval. Use one of: ${ALL_INTERVALS.join(', ')}`,
    );
  }
  return v;
}

function parseIntInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new BadRequestException(`Invalid number: ${raw}`);
  return Math.min(Math.max(Math.floor(n), min), max);
}

@Controller('v2')
export class CandlesV2Controller {
  constructor(private readonly candles: CandlesV2Service) {}

  @Get('candles/:tokenAddress')
  async getCandles(
    @Param('tokenAddress') tokenAddress: string,
    @Query('interval') interval?: string,
    @Query('limit') limit?: string,
    @Query('endTime') endTime?: string,
  ) {
    const iv = parseInterval(interval);
    const lim = parseIntInRange(limit, 300, 1, 1000);
    const end = endTime
      ? parseIntInRange(endTime, Math.floor(Date.now() / 1000), 0, 2 ** 31 - 1)
      : undefined;

    const candles = await this.candles.readCandles(tokenAddress, iv, {
      endTime: end,
      limit: lim,
    });

    return {
      tokenAddress: tokenAddress.toLowerCase(),
      interval: iv,
      count: candles.length,
      candles,
    };
  }
}
