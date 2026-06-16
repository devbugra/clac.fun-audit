import { Module } from '@nestjs/common';
import { BlockchainV2Service } from './blockchain-v2.service';
import { CandlesV2Service } from './candles-v2.service';
import { CandlesV2Controller } from './candles-v2.controller';
import { TokensV2Gateway } from './tokens-v2.gateway';
import { TokensV2Service } from './tokens-v2.service';
import { TokensV2Controller } from './tokens-v2.controller';
import { TradesV2Controller } from './trades-v2.controller';
import { PrismaService } from '../prisma/prisma.service';

@Module({
  controllers: [TokensV2Controller, TradesV2Controller, CandlesV2Controller],
  providers: [
    BlockchainV2Service,
    CandlesV2Service,
    TokensV2Gateway,
    TokensV2Service,
    PrismaService,
  ],
  exports: [
    BlockchainV2Service,
    CandlesV2Service,
    TokensV2Gateway,
    TokensV2Service,
  ],
})
export class BlockchainV2Module {}
