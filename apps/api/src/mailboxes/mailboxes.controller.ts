import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  type ConnectSmtpImapRequest,
  ConnectSmtpImapRequestSchema,
  type Mailbox,
  type MailboxList,
  type MailboxTestResult,
  type ReplaceMailboxCredentialsRequest,
  ReplaceMailboxCredentialsRequestSchema,
  type SendingDomain,
  type SendingDomainList,
  type UpdateMailboxSettingsRequest,
  UpdateMailboxSettingsRequestSchema,
  type UpdateSendingDomainRequest,
  UpdateSendingDomainRequestSchema,
} from '@lga/contracts';
import {
  MailboxesService,
  type RequestMeta,
  SendingDomainsService,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import {
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireVerifiedEmail,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * SMTP/IMAP mailboxes (PRD MBX-02, MBX-05, MBX-06; ADR-0053). Everyone in the workspace sees the
 * mailboxes; `mailboxes.connect_own` (Owner, Admin, Member) connects and manages one's own, and
 * `mailboxes.manage_all` (Owner, Admin) any mailbox: the service checks ownership. Passwords are
 * write-only.
 */
@Controller('workspaces/:workspaceId/mailboxes')
@UseGuards(TenantGuard)
export class MailboxesController {
  constructor(private readonly mailboxes: MailboxesService) {}

  @Get()
  list(@CurrentAccess() access: WorkspaceAccess): Promise<MailboxList> {
    return this.mailboxes.list(access);
  }

  /** MBX-02: tests SMTP and IMAP login before storing; 422 with the mapped error otherwise. */
  @Post()
  @RequirePermission('mailboxes.connect_own')
  @RequireVerifiedEmail()
  connect(
    @Body(new ZodValidationPipe(ConnectSmtpImapRequestSchema)) body: ConnectSmtpImapRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<Mailbox> {
    return this.mailboxes.connect(access, body, meta);
  }

  @Get(':mailboxId')
  get(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<Mailbox> {
    return this.mailboxes.get(access, mailboxId);
  }

  @Post(':mailboxId/test')
  @HttpCode(200)
  @RequirePermission('mailboxes.connect_own')
  test(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<MailboxTestResult> {
    return this.mailboxes.test(access, mailboxId, meta);
  }

  @Put(':mailboxId/credentials')
  @RequirePermission('mailboxes.connect_own')
  replaceCredentials(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @Body(new ZodValidationPipe(ReplaceMailboxCredentialsRequestSchema))
    body: ReplaceMailboxCredentialsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<Mailbox> {
    return this.mailboxes.replaceCredentials(access, mailboxId, body, meta);
  }

  /** MBX-05: daily limit (above 50 needs `acknowledgeHighLimit`), spacing, name, signature. */
  @Patch(':mailboxId')
  @RequirePermission('mailboxes.connect_own')
  update(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @Body(new ZodValidationPipe(UpdateMailboxSettingsRequestSchema))
    body: UpdateMailboxSettingsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<Mailbox> {
    return this.mailboxes.updateSettings(access, mailboxId, body, meta);
  }

  @Post(':mailboxId/pause')
  @HttpCode(200)
  @RequirePermission('mailboxes.connect_own')
  pause(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<Mailbox> {
    return this.mailboxes.pause(access, mailboxId, meta);
  }

  @Post(':mailboxId/resume')
  @HttpCode(200)
  @RequirePermission('mailboxes.connect_own')
  resume(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<Mailbox> {
    return this.mailboxes.resume(access, mailboxId, meta);
  }

  /** Disconnect: credentials are crypto-shredded and the plan slot is freed. */
  @Delete(':mailboxId')
  @HttpCode(204)
  @RequirePermission('mailboxes.connect_own')
  async disconnect(
    @Param('mailboxId', UuidParamPipe) mailboxId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.mailboxes.disconnect(access, mailboxId, meta);
  }
}

/** Sending-domain health (PRD MBX-04): SPF, DKIM, DMARC and MX with fix steps. */
@Controller('workspaces/:workspaceId/sending-domains')
@UseGuards(TenantGuard)
export class SendingDomainsController {
  constructor(private readonly domains: SendingDomainsService) {}

  @Get()
  list(@CurrentAccess() access: WorkspaceAccess): Promise<SendingDomainList> {
    return this.domains.list(access);
  }

  /** MBX-04 AC2 "Re-check": mailbox owners for their own domain, Admins for any. */
  @Post(':domainId/check')
  @HttpCode(200)
  @RequirePermission('mailboxes.connect_own')
  check(
    @Param('domainId', UuidParamPipe) domainId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<SendingDomain> {
    return this.domains.recheck(access, domainId, meta);
  }

  /** Extra DKIM selectors to check; runs a fresh check. */
  @Patch(':domainId')
  @RequirePermission('sending_domains.manage')
  update(
    @Param('domainId', UuidParamPipe) domainId: string,
    @Body(new ZodValidationPipe(UpdateSendingDomainRequestSchema)) body: UpdateSendingDomainRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<SendingDomain> {
    return this.domains.update(access, domainId, body, meta);
  }
}
