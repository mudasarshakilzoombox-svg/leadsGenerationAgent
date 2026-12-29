import { Injectable } from '@nestjs/common';
import {
  type ReplySuggestion,
  ReplySuggestionSchema,
  type RequestSuggestion,
  type SuggestionState,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type RateLimitRule, RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import type { RequestMeta } from '../../audit/index.js';
import { ReplyJobs } from '../infrastructure/reply-jobs.js';
import { replyBlocked } from './replies.service.js';
import { ReplyStateReader } from './reply-state.js';

const SUGGEST_LIMIT: RateLimitRule = { scope: 'inbox:suggest', limit: 120, windowSeconds: 3600 };

const select = {
  id: true,
  messageId: true,
  version: true,
  status: true,
  bodyText: true,
  failureCode: true,
  createdAt: true,
} as const;

type Row = Prisma.ReplySuggestionGetPayload<{ select: typeof select }>;

const toView = (row: Row): ReplySuggestion =>
  ReplySuggestionSchema.parse({ ...row, createdAt: row.createdAt.toISOString() });

/**
 * Asking for a suggested reply (INB-05, ADR-0066). Opening a thread asks once per message and only
 * for the three categories of AC1; "Write another" is a person's click and costs a credit again.
 */
@Injectable()
export class SuggestionsService {
  constructor(
    private readonly state: ReplyStateReader,
    private readonly jobs: ReplyJobs,
    private readonly limiter: RateLimiter,
  ) {}

  /** The newest suggestion for the message a reply would answer. */
  async current(access: WorkspaceAccess, conversationId: string): Promise<SuggestionState> {
    const state = await this.state.read(access.db, access.workspaceId, conversationId);
    if (!state) throw new DomainError('NOT_FOUND', 'Conversation not found.');
    return { suggestion: state.answering ? await this.latest(access, state.answering.id) : null };
  }

  async request(
    access: WorkspaceAccess,
    conversationId: string,
    body: RequestSuggestion,
    meta: RequestMeta,
  ): Promise<SuggestionState> {
    const { workspaceId, userId } = access;
    const state = await this.state.read(access.db, workspaceId, conversationId);
    if (!state) throw new DomainError('NOT_FOUND', 'Conversation not found.');
    const message = await access.db.message.findFirst({
      where: { id: body.messageId, workspaceId, conversationId, direction: 'INBOUND' },
      select: { id: true },
    });
    if (!message) throw new DomainError('NOT_FOUND', 'Message not found.');

    const existing = await this.latest(access, body.messageId);
    if (!body.again) {
      const allowed = state.autoSuggest && state.answering?.id === body.messageId;
      if (existing || !allowed) return { suggestion: existing };
    } else {
      if (state.block) throw replyBlocked(state.block);
      if (existing?.status === 'PENDING')
        throw new DomainError('CONFLICT', 'A suggestion is already being written.');
    }
    await this.limiter.consume(SUGGEST_LIMIT, workspaceId);
    let row: Row;
    try {
      row = await access.db.replySuggestion.create({
        data: {
          workspaceId,
          messageId: body.messageId,
          version: (existing?.version ?? 0) + 1,
          instructions: body.instruction ?? null,
          requestedByUserId: userId,
        },
        select,
      });
    } catch (error) {
      // Two people opened the thread at the same moment: both see the one suggestion.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        return { suggestion: await this.latest(access, body.messageId) };
      throw error;
    }
    await this.jobs.enqueueSuggest({
      workspaceId,
      suggestionId: row.id,
      actorUserId: userId,
      requestId: meta.requestId ?? 'api',
    });
    return { suggestion: toView(row) };
  }

  private async latest(
    access: WorkspaceAccess,
    messageId: string,
  ): Promise<ReplySuggestion | null> {
    const row = await access.db.replySuggestion.findFirst({
      where: { workspaceId: access.workspaceId, messageId },
      orderBy: { version: 'desc' },
      select,
    });
    return row ? toView(row) : null;
  }
}
