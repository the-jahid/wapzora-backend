import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { ClerkAuthGuard, CurrentUser } from '../auth/auth.guard';
import { apiError } from '../chat-agents/chat-agents.types';
import type { User } from '../generated/prisma/client';
import { FollowUpsService, type ResultStatus } from './follow-ups.service';

const STATUSES: ResultStatus[] = [
  'draft',
  'sent',
  'skipped',
  'failed',
  'sending',
];

function parsePage(query?: string) {
  const page = Number(query ?? 1);
  if (!Number.isInteger(page) || page < 1 || page > 1_000_000)
    throw apiError(HttpStatus.BAD_REQUEST, 'Invalid result page');
  return page;
}

function parseStatus(query?: string) {
  if (!query) return undefined;
  if (!STATUSES.includes(query as ResultStatus))
    throw apiError(HttpStatus.BAD_REQUEST, 'Invalid result status');
  return query as ResultStatus;
}

@ApiExcludeController()
@UseGuards(ClerkAuthGuard)
@Controller('v1/dashboard/follow-ups/:phoneNumberId')
export class FollowUpsController {
  constructor(private readonly followUps: FollowUpsService) {}

  @Get()
  async get(
    @CurrentUser() user: User,
    @Param('phoneNumberId') id: string,
    @Query('page') page?: string,
    @Query('status') status?: string,
  ) {
    return {
      success: true,
      data: await this.followUps.get(
        user.id,
        id,
        parsePage(page),
        parseStatus(status),
      ),
    };
  }

  // Asks the number's phone for its last 30 days of 1:1 chats, kept for
  // follow-ups only. The chats arrive over the next minutes; GET shows progress.
  @Post('phone-chats/import')
  @HttpCode(202)
  async importPhoneChats(
    @CurrentUser() user: User,
    @Param('phoneNumberId') id: string,
  ) {
    return {
      success: true,
      data: await this.followUps.importPhoneChats(user.id, id),
    };
  }

  @Post('results/:conversationId/send')
  async sendDraft(
    @CurrentUser() user: User,
    @Param('phoneNumberId') id: string,
    @Param('conversationId') conversationId: string,
    @Body() body: unknown,
    @Query('page') page?: string,
    @Query('status') status?: string,
  ) {
    const input = (body ?? {}) as Record<string, unknown>;
    if (input.message !== undefined && typeof input.message !== 'string')
      throw apiError(HttpStatus.BAD_REQUEST, 'message must be text');
    const filter = parseStatus(status);
    const pageNumber = parsePage(page);
    await this.followUps.sendDraft(user.id, id, conversationId, input.message);
    return {
      success: true,
      data: await this.followUps.get(user.id, id, pageNumber, filter),
    };
  }

  @Put()
  async save(
    @CurrentUser() user: User,
    @Param('phoneNumberId') id: string,
    @Body() body: unknown,
  ) {
    const input = (body ?? {}) as Record<string, unknown>;
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    const interval = input.interval_hours;
    if (!prompt || prompt.length > 8000)
      throw apiError(
        HttpStatus.BAD_REQUEST,
        'Enter follow-up instructions of up to 8,000 characters',
      );
    if (
      typeof interval !== 'number' ||
      !Number.isInteger(interval) ||
      interval < 1 ||
      interval > 8760
    ) {
      throw apiError(
        HttpStatus.BAD_REQUEST,
        'Enter a recheck interval from 1 to 8,760 hours',
      );
    }
    if (typeof input.enabled !== 'boolean')
      throw apiError(HttpStatus.BAD_REQUEST, 'enabled must be true or false');
    return {
      success: true,
      data: await this.followUps.save(user.id, id, {
        prompt,
        intervalHours: interval,
        enabled: input.enabled,
      }),
    };
  }

  @Post('review')
  @HttpCode(202)
  async review(@CurrentUser() user: User, @Param('phoneNumberId') id: string) {
    return {
      success: true,
      data: await this.followUps.requestReview(user.id, id),
    };
  }
}
