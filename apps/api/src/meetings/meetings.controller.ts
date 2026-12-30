import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type CreateMeetingRequest,
  CreateMeetingRequestSchema,
  type MeetingForm,
  type MeetingFormQuery,
  MeetingFormQuerySchema,
  type MeetingItem,
  MeetingQuerySchema,
  type UpdateMeetingRequest,
  UpdateMeetingRequestSchema,
} from '@lga/contracts';
import {
  formatEtag,
  MeetingQueries,
  MeetingsService,
  parseIfMatch,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * Meetings logged by hand (PRD MTG-02, ADR-0067). Every member reads; `meetings.manage` logs,
 * changes and cancels. Logging one stops the person's sequences.
 */
@Controller('workspaces/:workspaceId/meetings')
@UseGuards(TenantGuard)
export class MeetingsController {
  constructor(
    private readonly meetings: MeetingsService,
    private readonly queries: MeetingQueries,
  ) {}

  @Get()
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(MeetingQuerySchema)) query: z.infer<typeof MeetingQuerySchema>,
  ): Promise<{ data: MeetingItem[]; nextCursor: null }> {
    return this.queries.list(access, query.when);
  }

  /** What the "Log meeting" dialog shows for a person: leads, sequences that stop, hosts. */
  @Get('form')
  form(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(MeetingFormQuerySchema)) query: MeetingFormQuery,
  ): Promise<MeetingForm> {
    return this.queries.form(access, query);
  }

  @Post()
  @RequirePermission('meetings.manage')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(201)
  async create(
    @Body(new ZodValidationPipe(CreateMeetingRequestSchema)) body: CreateMeetingRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeetingItem> {
    const { id } = await this.meetings.create(access, body, meta);
    return this.item(access, id, res);
  }

  /** Reschedule or edit (If-Match). */
  @Patch(':meetingId')
  @RequirePermission('meetings.manage')
  async update(
    @Param('meetingId', UuidParamPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(UpdateMeetingRequestSchema)) body: UpdateMeetingRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeetingItem> {
    await this.meetings.update(access, id, parseIfMatch(ifMatch), body, meta);
    return this.item(access, id, res);
  }

  /** The lead goes back to its earlier stage; stopped sequences stay stopped (If-Match). */
  @Post(':meetingId/cancel')
  @RequirePermission('meetings.manage')
  @HttpCode(200)
  async cancel(
    @Param('meetingId', UuidParamPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeetingItem> {
    await this.meetings.cancel(access, id, parseIfMatch(ifMatch), meta);
    return this.item(access, id, res);
  }

  private async item(access: WorkspaceAccess, id: string, res: Response): Promise<MeetingItem> {
    const meeting = await this.queries.item(access, id);
    res.setHeader('ETag', formatEtag(meeting.rowVersion));
    return meeting;
  }
}
