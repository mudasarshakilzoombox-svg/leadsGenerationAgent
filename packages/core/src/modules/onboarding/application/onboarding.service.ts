import { Injectable } from '@nestjs/common';
import type { MilestoneKey } from '@lga/contracts';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import type { RequestMeta } from '../../audit/index.js';
import { WorkspaceSettingsService } from '../../workspaces/index.js';

/** Milestone acknowledgement and checklist dismissal (PRD WS-08, ADR-0043). */
@Injectable()
export class OnboardingService {
  constructor(private readonly settings: WorkspaceSettingsService) {}

  /** The caller has seen `key`. Idempotent: a second call changes nothing. */
  async markSeen(access: WorkspaceAccess, key: MilestoneKey): Promise<void> {
    await access.db.userMilestone.createMany({
      data: [{ workspaceId: access.workspaceId, userId: access.userId, key }],
      skipDuplicates: true,
    });
  }

  /** PRD WS-08 AC2 (Owner only, `onboarding.dismiss`): hide or restore the checklist. */
  async setDismissed(
    access: WorkspaceAccess,
    dismissed: boolean,
    meta: RequestMeta,
  ): Promise<void> {
    await this.settings.setOnboardingDismissed(access, dismissed, meta);
  }
}
