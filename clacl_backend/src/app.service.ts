import { Injectable } from '@nestjs/common';
import { PrismaService } from './prisma/prisma.service';
import { activeConfig } from './config/monad.config';

@Injectable()
export class AppService {
  constructor(private readonly prisma: PrismaService) {}

  getHealth() {
    return {
      status: 'ok',
      service: 'clac-backend',
      now: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
    };
  }

  async getReadiness() {
    await this.prisma.$queryRaw`SELECT 1`;
    return {
      status: 'ready',
      database: 'ok',
      chainId: activeConfig.chainId,
      factoryAddress: activeConfig.factoryAddress,
    };
  }

  async getStats() {
    // V2-only stats. V1 tables are no longer indexed.
    const now = Math.floor(Date.now() / 1000);
    const [totalTrades, tokens, sync] = await Promise.all([
      this.prisma.tradeV2.count(),
      this.prisma.tokenV2.findMany({
        select: { deathFinalized: true, deathTime: true, volume24h: true },
      }),
      this.prisma.syncStateV2.findUnique({
        where: { id: 1 },
        select: { factoryPaused: true },
      }),
    ]);

    let totalVolume = 0;
    let liveCount = 0;
    let clacdCount = 0;

    for (const t of tokens) {
      totalVolume += Number(t.volume24h ?? 0);
      // A token is "clac'd" once its death clock elapses (now >= deathTime),
      // matching what the cards show (💀 CLAC'D is time-based), not only after
      // the on-chain DeathFinalized event has been indexed. Previously an
      // expired-but-not-yet-finalized token fell into neither branch, so both
      // liveCount and clacdCount read 0 even with active tokens on screen.
      if (t.deathFinalized || t.deathTime <= now) clacdCount++;
      else liveCount++;
    }

    return {
      totalTrades,
      totalVolume: totalVolume.toFixed(1),
      liveCount,
      clacdCount,
      paused: sync?.factoryPaused ?? false,
    };
  }
}
