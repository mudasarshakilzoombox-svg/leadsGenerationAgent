import { Body, Controller, Param, Patch, UseGuards } from '@nestjs/common';
import {
  type ConversationDetail,
  type OverrideClassificationRequest,
  OverrideClassificationRequestSchema,
  type Task,
  type UpdateTaskRequest,
  UpdateTaskRequestSchema,
} from '@lga/contracts';
import {
  OutreachQueries,
  ReplyReviewService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * Replies (PRD INB-02 AC2, INB-03; ADR-0065): people correct or confirm what the classifier said,
 * and close inbox tasks. Reading conversations is in the dashboard controller until the unified
 * inbox (P4.2).
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class InboxController {
  constructor(
    private readonly review: ReplyReviewService,
    private readonly outreach: OutreachQueries,
  ) {}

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
