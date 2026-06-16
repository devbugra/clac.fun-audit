import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PrismaService } from './prisma/prisma.service';
import { unlink } from 'fs/promises';
import { basename } from 'path';
import { AdminPasswordGuard } from './common/guards/admin-password.guard';
import { BlockchainV2Service } from './blockchain-v2/blockchain-v2.service';

@Controller('admin')
@UseGuards(AdminPasswordGuard)
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly chain: BlockchainV2Service,
  ) {}

  @Get('v2/tokens')
  async getV2Tokens(@Query('limit') limitParam?: string) {
    const parsed = Number(limitParam ?? 100);
    const limit = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 500) : 100;
    return this.prisma.tokenV2.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        address: true,
        name: true,
        symbol: true,
        imageURI: true,
        deathFinalized: true,
        createdAt: true,
      },
    });
  }

  @Get('v2/tokens/hidden')
  async getHiddenTokens() {
    return this.prisma.hiddenTokenV2.findMany({
      orderBy: { createdAt: 'desc' },
      select: { address: true, createdAt: true },
    });
  }

  @Delete('v2/tokens/:address')
  async deleteV2Token(@Param('address') address: string) {
    const lower = address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(lower)) throw new NotFoundException('Invalid address');
    const token = await this.prisma.tokenV2.findUnique({
      where: { address: lower },
      select: { address: true, imageURI: true },
    });
    if (!token) throw new NotFoundException('Token not found');

    try {
      await this.prisma.$transaction([
        this.prisma.tradeV2.deleteMany({ where: { tokenAddress: lower } }),
        this.prisma.holderV2.deleteMany({ where: { tokenAddress: lower } }),
        this.prisma.lotteryWinV2.deleteMany({ where: { tokenAddress: lower } }),
        this.prisma.claimV2.deleteMany({ where: { tokenAddress: lower } }),
        // CandleV2 has an FK to TokenV2.address; it MUST be cleared before the
        // token row, otherwise the delete violates the constraint and the whole
        // transaction rolls back (this is why delete previously "didn't work").
        this.prisma.candleV2.deleteMany({ where: { tokenAddress: lower } }),
        // Blacklist the address so the indexer's bootstrap/resync never
        // re-creates it from chain (the token still exists on-chain).
        this.prisma.hiddenTokenV2.upsert({
          where: { address: lower },
          create: { address: lower },
          update: {},
        }),
        this.prisma.tokenV2.delete({ where: { address: lower } }),
      ]);
    } catch (err) {
      this.logger.error(`Failed to delete V2 token ${lower}`, err instanceof Error ? err.stack : String(err));
      throw err;
    }

    // Drop it from the live multiplexed subscription + in-memory hidden set so
    // incoming events stop hitting a now-missing token row immediately.
    this.chain.forgetToken(lower);

    const imageURI = (token.imageURI ?? '').trim();
    if (imageURI.includes('/uploads/')) {
      const filename = basename(imageURI);
      if (filename) {
        try {
          await unlink(`uploads/${filename}`);
        } catch (e) {
          this.logger.warn(`Failed to unlink upload ${filename}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }

    this.logger.log(`Deleted V2 token ${lower}`);
    return { ok: true, deletedAddress: lower };
  }

  /**
   * Undo a delete: clear the blacklist entry and re-index the token from chain.
   *
   *   POST /api/admin/v2/tokens/:address/restore
   */
  @Post('v2/tokens/:address/restore')
  async restoreV2Token(@Param('address') address: string) {
    const lower = address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(lower)) throw new BadRequestException('Invalid address');
    await this.prisma.hiddenTokenV2.deleteMany({ where: { address: lower } });
    this.chain.unhideToken(lower); // must clear before rescan re-attaches the listener
    const result = await this.chain.triggerTokenRescan(lower, 0);
    this.logger.log(`Restored V2 token ${lower}`);
    return { ok: true, restoredAddress: lower, ...result };
  }

  /**
   * Re-discover tokens from the factory and replay events from `fromBlock`.
   * Use after a DB wipe to rebuild indexer state from chain truth.
   *
   *   POST /api/admin/v2/resync                  → from block 0
   *   POST /api/admin/v2/resync?fromBlock=12345  → from a specific block
   */
  @Post('v2/resync')
  async resync(@Query('fromBlock') fromBlockParam?: string) {
    const fromBlock =
      fromBlockParam !== undefined ? Number(fromBlockParam) : 0;
    if (!Number.isFinite(fromBlock) || fromBlock < 0) {
      throw new BadRequestException('Invalid fromBlock');
    }
    this.logger.log(`Admin resync requested from block ${fromBlock}`);
    return this.chain.triggerFullResync(fromBlock);
  }

  /**
   * Rescan a single token's events across a block window.
   *
   *   POST /api/admin/v2/rescan/:address?fromBlock=N&toBlock=M
   */
  @Post('v2/rescan/:address')
  async rescanToken(
    @Param('address') address: string,
    @Query('fromBlock') fromBlockParam?: string,
    @Query('toBlock') toBlockParam?: string,
  ) {
    const lower = address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(lower)) {
      throw new BadRequestException('Invalid address');
    }
    const fromBlock = fromBlockParam !== undefined ? Number(fromBlockParam) : 0;
    if (!Number.isFinite(fromBlock) || fromBlock < 0) {
      throw new BadRequestException('Invalid fromBlock');
    }
    const toBlock =
      toBlockParam !== undefined ? Number(toBlockParam) : undefined;
    if (toBlock !== undefined && (!Number.isFinite(toBlock) || toBlock < 0)) {
      throw new BadRequestException('Invalid toBlock');
    }
    this.logger.log(
      `Admin token rescan ${lower} from=${fromBlock} to=${toBlock ?? 'head'}`,
    );
    return this.chain.triggerTokenRescan(lower, fromBlock, toBlock);
  }
}
