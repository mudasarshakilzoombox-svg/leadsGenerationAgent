import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type AssignConversationRequest,
  AssignConversationRequestSchema,
  type BookingLinks,
  type ConversationDetail,
  ConversationDetailQuerySchema,
  type ConversationItem,
  type ConversationQuery,
  ConversationQuerySchema,
  type OverrideClassificationRequest,
  OverrideClassificationRequestSchema,
  type PendingReply,
  type RequestSuggestion,
  RequestSuggestionSchema,
  type SendReplyRequest,
  SendReplyRequestSchema,
  type SetBookingLinkRequest,
  SetBookingLinkRequestSchema,
  type SuggestionState,
  type Task,
  type UnreadCount,
  type UpdateConversationRequest,
  UpdateConversationRequestSchema,
  type UpdateTaskRequest,
  UpdateTaskRequestSchema,
} from '@lga/contracts';
import {
  ConversationsService,
  MembersService,
  OutreachQueries,
  type PageResult,
  RepliesService,
  ReplyReviewService,
  type RequestMeta,
  SuggestionsService,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { z } from 'zod';
import {
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireVerifiedEmail,
  SelfService,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * The unified inbox (PRD INB-01, INB-04, INB-05; ADR-0066) and corrections of the classifier
 * (INB-02 AC2, INB-03; ADR-0065). Every member reads; `inbox.reply` answers, `inbox.assign`
 * assigns. A reply is stored here and sent by the worker through the OutboundSender.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class InboxController {
  constructor(
    private readonly review: ReplyReviewService,
    private readonly outreach: OutreachQueries,
    private readonly inbox: ConversationsService,
    private readonly replies: RepliesService,
    private readonly suggestions: SuggestionsService,
    private readonly members: MembersService,
  ) {}

  @Get('conversations')
  conversations(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(ConversationQuerySchema)) query: ConversationQuery,
  ): Promise<PageResult<ConversationItem>> {
    return this.outreach.conversations(access, query);
  }

  /** The number in the navigation (polled). Declared before `:conversationId`. */
  @Get('conversations/unread-count')
  async unreadCount(@CurrentAccess() access: WorkspaceAccess): Promise<UnreadCount> {
    return { unread: await this.inbox.unreadCount(access) };
  }

  @Get('conversations/:conversationId')
  conversation(
    @CurrentAccess() access: WorkspaceAccess,
    @Param('conversationId', UuidParamPipe) id: string,
    @Query(new ZodValidationPipe(ConversationDetailQuerySchema))
    query: z.infer<typeof ConversationDetailQuerySchema>,
  ): Promise<ConversationDetail> {
    return this.outreach.conversation(access, id, { images: query.images === '1' });
  }

  /** Read or unread, done, reopened, snoozed (INB-04 AC3). */
  @Patch('conversations/:conversationId')
  @RequirePermission('inbox.reply')
  async update(
    @Param('conversationId', UuidParamPipe) id: string,
    @Body(new ZodValidationPipe(UpdateConversationRequestSchema)) body: UpdateConversationRequest,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<ConversationDetail> {
    await this.inbox.update(access, id, body);
    return this.outreach.conversation(access, id);
  }

  @Put('conversations/:conversationId/assignee')
  @RequirePermission('inbox.assign')
  async assign(
    @Param('conversationId', UuidParamPipe) id: string,
    @Body(new ZodValidationPipe(AssignConversationRequestSchema)) body: AssignConversationRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ConversationDetail> {
    await this.inbox.assign(access, id, body, meta);
    return this.outreach.conversation(access, id);
  }

  /** INB-04: 202, the worker sends it; the thread shows how it went. */
  @Post('conversations/:conversationId/replies')
  @RequirePermission('inbox.reply')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  reply(
    @Param('conversationId', UuidParamPipe) id: string,
    @Body(new ZodValidationPipe(SendReplyRequestSchema)) body: SendReplyRequest,
    // Checked by the interceptor; kept on the row as the lasting guard.
    @Headers('idempotency-key') key: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<PendingReply> {
    return this.replies.send(access, id, body, key, meta);
  }

  @Get('conversations/:conversationId/suggestion')
  suggestion(
    @Param('conversationId', UuidParamPipe) id: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<SuggestionState> {
    return this.suggestions.current(access, id);
  }

  /** INB-05: 1 credit when the suggestion is usable. */
  @Post('conversations/:conversationId/suggestion')
  @RequirePermission('inbox.reply')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  suggest(
    @Param('conversationId', UuidParamPipe) id: string,
    @Body(new ZodValidationPipe(RequestSuggestionSchema)) body: RequestSuggestion,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<SuggestionState> {
    return this.suggestions.request(access, id, body, meta);
  }

  /** MTG-01: the caller's own booking link and the workspace's. */
  @Get('booking-link')
  bookingLinks(@CurrentAccess() access: WorkspaceAccess): Promise<BookingLinks> {
    return this.members.bookingLinks(access);
  }

  @Put('booking-link')
  @SelfService()
  setBookingLink(
    @Body(new ZodValidationPipe(SetBookingLinkRequestSchema)) body: SetBookingLinkRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<BookingLinks> {
    return this.members.setBookingLink(access, body.url, meta);
  }

  @Patch('conversations/:conversationId/messages/:messageId/classification')
  @RequirePermission('classifications.override')
  async override(
    @Param('conversationId', UuidParamPipe) conversationId: string,
    @Param('messageId', UuidParamPipe) messageId: string,
    @Body(new ZodValidationPipe(OverrideClassificationRequestSchema))
    body: OverrideClassificationRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ConversationDetail> {
    await this.review.override(access, conversationId, messageId, body, meta);
    return this.outreach.conversation(access, conversationId);
  }

  @Patch('tasks/:taskId')
  @RequirePermission('inbox.reply')
  updateTask(
    @Param('taskId', UuidParamPipe) taskId: string,
    @Body(new ZodValidationPipe(UpdateTaskRequestSchema)) body: UpdateTaskRequest,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<Task> {
    return this.review.updateTask(access, taskId, body);
  }
}
