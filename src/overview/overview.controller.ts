import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { User } from '../generated/prisma/client';
import { ClerkAuthGuard, CurrentUser } from '../auth/auth.guard';
import { OverviewService, validTimeZone } from './overview.service';

// The dashboard's Overview page. tz is the viewer's IANA time zone, so the
// chart's days match their calendar; anything unknown falls back to UTC.
@ApiExcludeController()
@UseGuards(ClerkAuthGuard)
@Controller('v1/dashboard/overview')
export class OverviewController {
  constructor(private readonly overview: OverviewService) {}

  @Get()
  async get(@CurrentUser() user: User, @Query('tz') tz?: string) {
    return {
      success: true,
      message: 'Overview retrieved successfully',
      data: await this.overview.get(user.id, validTimeZone(tz)),
    };
  }
}
