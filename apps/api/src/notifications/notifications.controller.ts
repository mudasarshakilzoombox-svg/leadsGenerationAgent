import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  type NotificationPage,
  type NotificationPreferences,
  type NotificationQuery,
  NotificationQuerySchema,
  type UnreadCount,
  type UpdateNotificationPreferences,
  UpdateNotificationPreferencesSchema,
} from '@lga/contracts';
import { NotificationCenter, type WorkspaceAccess, ZodValidationPipe } from '@lga/core';
import { CurrentAccess, SelfService, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * The bell and the notification settings of the signed-in member in this workspace (PRD NOT-01,
 * NOT-02; ADR-0067). The service binds every query to the caller, so nobody reaches another
 * member's; every role may read and set their own.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class NotificationsController {
  constructor(private readonly center: NotificationCenter) {}

  @Get('notifications')
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(NotificationQuerySchema)) query: NotificationQuery,
  ): Promise<NotificationPage> {
    return this.center.list(access, query);
  }

  /** The number on the bell (polled). */
  @Get('notifications/unread-count')
  async unreadCount(@CurrentAccess() access: WorkspaceAccess): Promise<UnreadCount> {
    return { unread: await this.center.unreadCount(access) };
  }

  @Post('notifications/read-all')
  @SelfService()
  @HttpCode(200)
  async readAll(@CurrentAccess() access: WorkspaceAccess): Promise<UnreadCount> {
    return { unread: await this.center.markAllRead(access) };
  }

  @Post('notifications/:notificationId/read')
  @SelfService()
  @HttpCode(200)
  async read(
    @Param('notificationId', UuidParamPipe) id: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<UnreadCount> {
    return { unread: await this.center.markRead(access, id) };
  }

  @Get('notification-preferences')
  preferences(@CurrentAccess() access: WorkspaceAccess): Promise<NotificationPreferences> {
    return this.center.preferences(access);
  }

  @Patch('notification-preferences')
  @SelfService()
  setPreferences(
    @Body(new ZodValidationPipe(UpdateNotificationPreferencesSchema))
    body: UpdateNotificationPreferences,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<NotificationPreferences> {
    return this.center.setPreferences(access, body);
  }
}
