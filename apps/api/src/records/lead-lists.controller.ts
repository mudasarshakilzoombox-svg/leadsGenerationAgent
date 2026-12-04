import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Patch,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type AddListMembersRequest,
  AddListMembersRequestSchema,
  type AddListMembersResult,
  type CreateLeadListRequest,
  CreateLeadListRequestSchema,
  type LeadList,
  type RemoveListMembersRequest,
  RemoveListMembersRequestSchema,
  type UpdateLeadListRequest,
  UpdateLeadListRequestSchema,
} from '@lga/contracts';
import {
  LeadListsService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { API_PREFIX } from '../api-prefix.js';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * Lead lists (SCO-05 basics, DISC-05 AC3 "add to list", ADR-0049): create, rename, delete, add
 * leads (or contacts for an ICP: missing leads are created) and remove them. Reads are in
 * DashboardController.
 */
@Controller('workspaces/:workspaceId/lead-lists')
@UseGuards(TenantGuard)
export class LeadListsController {
  constructor(private readonly lists: LeadListsService) {}

  @Post()
  @RequirePermission('contacts.edit')
  async create(
    @Body(new ZodValidationPipe(CreateLeadListRequestSchema)) body: CreateLeadListRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LeadList> {
    const list = await this.lists.create(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/lead-lists/${list.id}`);
    return list;
  }

  @Patch(':listId')
  @RequirePermission('contacts.edit')
  update(
    @Param('listId', UuidParamPipe) listId: string,
    @Body(new ZodValidationPipe(UpdateLeadListRequestSchema)) body: UpdateLeadListRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<LeadList> {
    return this.lists.update(access, listId, body, meta);
  }

  @Delete(':listId')
  @RequirePermission('contacts.edit')
  @HttpCode(204)
  async remove(
    @Param('listId', UuidParamPipe) listId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.lists.remove(access, listId, meta);
  }

  /** `{ leadIds }`, or `{ contactIds, icpId }`: contacts without a lead for the ICP get one. */
  @Post(':listId/members')
  @RequirePermission('contacts.edit')
  @HttpCode(200)
  addMembers(
    @Param('listId', UuidParamPipe) listId: string,
    @Body(new ZodValidationPipe(AddListMembersRequestSchema)) body: AddListMembersRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<AddListMembersResult> {
    return this.lists.addMembers(access, listId, body, meta);
  }

  @Post(':listId/members/remove')
  @RequirePermission('contacts.edit')
  @HttpCode(200)
  removeMembers(
    @Param('listId', UuidParamPipe) listId: string,
    @Body(new ZodValidationPipe(RemoveListMembersRequestSchema)) body: RemoveListMembersRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<{ removed: number }> {
    return this.lists.removeMembers(access, listId, body, meta);
  }
}
