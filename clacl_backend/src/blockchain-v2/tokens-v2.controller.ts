import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  Patch,
  Query,
} from '@nestjs/common';
import { ethers } from 'ethers';
import { TokensV2Service } from './tokens-v2.service';
import { UpdateSocialsDto } from './dto/update-socials.dto';

const SIGNATURE_MAX_AGE_MS = 10 * 60 * 1000;

@Controller('v2/tokens')
export class TokensV2Controller {
  constructor(private readonly service: TokensV2Service) {}

  @Get()
  list(
    @Query('filter') filter?: 'live' | 'dying' | 'dead' | 'new' | 'hot',
    @Query('limit') limit?: string,
  ) {
    const lim = Math.min(Math.max(Number(limit ?? 50), 1), 100);
    return this.service.list(filter, lim);
  }

  @Get(':idOrSlug')
  async get(@Param('idOrSlug') idOrSlug: string) {
    const token = await this.service.byAddressOrSlug(idOrSlug);
    if (!token) throw new NotFoundException(`Token not found: ${idOrSlug}`);
    return token;
  }

  @Get(':address/holders')
  holders(@Param('address') address: string) {
    return this.service.holders(address);
  }

  @Get(':address/trades')
  trades(@Param('address') address: string, @Query('limit') limit?: string) {
    const lim = Math.min(Math.max(Number(limit ?? 50), 1), 200);
    return this.service.trades(address, lim);
  }

  @Get(':address/lottery')
  lottery(@Param('address') address: string) {
    return this.service.lottery(address);
  }

  @Get(':address/claims')
  claims(@Param('address') address: string) {
    return this.service.claims(address);
  }

  @Patch(':address/socials')
  async updateSocials(
    @Param('address') address: string,
    @Body() body: UpdateSocialsDto,
    @Headers('x-wallet-signature') signature?: string,
    @Headers('x-wallet-address') walletAddress?: string,
    @Headers('x-signature-message') message?: string,
  ) {
    const lower = address.toLowerCase();

    if (!signature || !walletAddress || !message) {
      throw new ForbiddenException('Signature required');
    }

    // Message format: "clac.fun: update socials for <token> at <unix-ms>"
    const match = message.match(
      /^clac\.fun: update socials for (0x[a-fA-F0-9]{40}) at (\d+)$/,
    );
    if (!match) throw new ForbiddenException('Malformed signature message');
    const [, signedToken, tsStr] = match;
    if (signedToken.toLowerCase() !== lower) {
      throw new ForbiddenException('Signature address mismatch');
    }
    const ts = Number(tsStr);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > SIGNATURE_MAX_AGE_MS) {
      throw new ForbiddenException('Signature expired');
    }

    let recovered: string;
    try {
      recovered = ethers.verifyMessage(message, signature);
    } catch {
      throw new ForbiddenException('Invalid signature');
    }
    if (recovered.toLowerCase() !== walletAddress.toLowerCase()) {
      throw new ForbiddenException('Signature does not match wallet');
    }

    const token = await this.service.byAddressOrSlug(lower);
    if (!token) throw new NotFoundException(`Token not found: ${address}`);
    if (token.creator.toLowerCase() !== recovered.toLowerCase()) {
      throw new ForbiddenException('Only the token creator can update socials');
    }

    return this.service.updateSocials(lower, body);
  }
}
