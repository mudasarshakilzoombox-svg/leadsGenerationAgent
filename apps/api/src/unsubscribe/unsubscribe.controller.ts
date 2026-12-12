import { Body, Controller, Get, Headers, Param, Post, Res } from '@nestjs/common';
import { type RequestMeta, UnsubscribeService } from '@lga/core';
import type { Response } from 'express';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { Meta, Public } from '../auth/request-context.js';
import {
  confirmPage,
  donePage,
  failedPage,
  invalidPage,
  UNSUBSCRIBE_PAGE_HEADERS,
} from './unsubscribe-page.js';

/**
 * Unsubscribe links (PRD SND-05, 07-email §5, ADR-0062), outside the /api/v1 prefix on the links
 * domain and the app host. GET shows a confirmation page and changes nothing, so link scanners
 * cannot unsubscribe anyone. POST applies it: the page's form, or the mailbox provider's RFC 8058
 * one-click request (`List-Unsubscribe=One-Click`, no cookies). The token is the credential;
 * CSRF checks do not apply (`/u/` is exempt in OriginCheckMiddleware). Valid tokens always get a
 * 200, even when already unsubscribed.
 */
@Controller('u')
export class UnsubscribeController {
  constructor(
    private readonly unsubscribe: UnsubscribeService,
    @InjectPinoLogger(UnsubscribeController.name) private readonly logger: PinoLogger,
  ) {}

  @Get(':token')
  @Public()
  async show(@Param('token') token: string, @Res() res: Response): Promise<void> {
    const page = await this.unsubscribe.describe(token);
    res.set(UNSUBSCRIBE_PAGE_HEADERS);
    if (!page) {
      res.status(400).send(invalidPage());
      return;
    }
    res.status(200).send(confirmPage(page.senderName));
  }

  @Post(':token')
  @Public()
  async apply(
    @Param('token') token: string,
    @Body() body: unknown,
    @Headers('content-type') contentType: string | undefined,
    @Meta() meta: RequestMeta,
    @Res() res: Response,
  ): Promise<void> {
    res.set(UNSUBSCRIBE_PAGE_HEADERS);
    const field =
      body && typeof body === 'object'
        ? (body as Record<string, unknown>)['List-Unsubscribe']
        : undefined;
    // RFC 8058 allows multipart/form-data, which our own form never sends.
    const oneClick = field === 'One-Click' || (contentType ?? '').startsWith('multipart/form-data');
    try {
      const page = await this.unsubscribe.apply(token, oneClick ? 'ONE_CLICK' : 'LINK', {
        // No IP or user agent: the person is not a user of ours (data minimisation).
        requestId: meta.requestId,
      });
      if (!page) {
        res.status(400).send(invalidPage());
        return;
      }
      res.status(200).send(donePage(page.senderName));
    } catch (error) {
      this.logger.error({ err: error }, 'unsubscribe failed');
      res.status(500).send(failedPage());
    }
  }
}
