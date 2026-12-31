import {
  INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS,
  INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS,
  INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA,
  INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS,
  type InboundEmailExpertIntakeLane,
  type InboundEmailExpertLaneResponse,
  type InboundEmailExpertQualification,
  type InboundEmailExpertRatingLane,
  type InboundEmailExpertSettingsPatchRequest,
  type InboundEmailExpertSettingsResponse,
  type InboundEmailExpertTopicLane,
} from '@sara/contracts'

import {
  emailGateLaneAService,
  type EmailGateLaneAService,
  type EmailGateLaneASettings,
} from './EmailGateLaneAService'
import {
  emailGateLaneBService,
  type EmailGateLaneBService,
  type EmailGateLaneBSettings,
} from './EmailGateLaneBService'
import {
  emailGateLaneDService,
  type EmailGateLaneDService,
  type EmailGateLaneDSettings,
} from './EmailGateLaneDService'
import { emailGateScopeService, type EmailGateScopeService } from './EmailGateScopeService'

type Identity = { tenantId: string; userId: string }

export type InboundEmailExpertLaneADependency = Pick<
  EmailGateLaneAService,
  | 'getSettings'
  | 'updateSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
>
export type InboundEmailExpertLaneBDependency = Pick<
  EmailGateLaneBService,
  | 'getSettings'
  | 'updateSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
>
export type InboundEmailExpertLaneDDependency = Pick<
  EmailGateLaneDService,
  | 'getSettings'
  | 'updateSettings'
  | 'getEffectiveSettings'
  | 'getDefaultSettings'
  | 'getConfigVersion'
  | 'getConfigHash'
>
export type InboundEmailExpertScopeDependency = Pick<EmailGateScopeService, 'listMailboxes'>

export interface InboundEmailExpertLaneDependencies {
  intake: InboundEmailExpertLaneADependency
  topic: InboundEmailExpertLaneBDependency
  rating: InboundEmailExpertLaneDDependency
}

export interface InboundEmailExpertSettingsServiceDependencies {
  lanes: InboundEmailExpertLaneDependencies
  scope: InboundEmailExpertScopeDependency
}

const QUALIFICATION: InboundEmailExpertQualification = {
  security: { method: 'rspamd', fallback: 'deterministic', llm_usage: 'never' },
  intake: { method: 'deterministic', llm_usage: 'never' },
  topic: { method: 'embeddings', llm_usage: 'never' },
  rating: { method: 'deterministic', llm_usage: 'never' },
  post_keep_enrichment: {
    method: 'deterministic_extraction',
    llm_usage: 'optional_post_keep',
  },
}

/**
 * Canonical aggregate owner for the Expert settings surface.
 *
 * The three lane services remain the only owners of normalization and persistence. This service
 * projects their complete effective settings, restricts writes to the Expert-only allowlists and
 * passes one-lane optimistic concurrency into each lane's globally serialized partial writer.
 */
export class InboundEmailExpertSettingsService {
  private readonly lanes: InboundEmailExpertLaneDependencies
  private readonly scope: InboundEmailExpertScopeDependency

  constructor(dependencies: Partial<InboundEmailExpertSettingsServiceDependencies> = {}) {
    this.lanes =
      dependencies.lanes ??
      ({
        intake: emailGateLaneAService,
        topic: emailGateLaneBService,
        rating: emailGateLaneDService,
      } satisfies InboundEmailExpertLaneDependencies)
    this.scope = dependencies.scope ?? emailGateScopeService
  }

  async getSettings(identity: Identity): Promise<InboundEmailExpertSettingsResponse> {
    const [intake, topic, rating, mailboxes] = await Promise.all([
      this.lanes.intake.getSettings(identity),
      this.lanes.topic.getSettings(identity),
      this.lanes.rating.getSettings(identity),
      this.scope.listMailboxes(identity),
    ])

    return {
      schema: INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA,
      qualification: QUALIFICATION,
      mailbox: { connected: mailboxes.length > 0, count: mailboxes.length },
      lanes: {
        intake: this.toIntakeLane(this.lanes.intake, intake),
        topic: this.toTopicLane(this.lanes.topic, topic),
        rating: this.toRatingLane(this.lanes.rating, rating),
      },
    }
  }

  async patchSettings(
    input: Identity & { request: InboundEmailExpertSettingsPatchRequest }
  ): Promise<InboundEmailExpertLaneResponse> {
    switch (input.request.lane) {
      case 'intake': {
        const saved = await this.lanes.intake.updateSettings({
          tenantId: input.tenantId,
          userId: input.userId,
          settings: input.request.changes,
          expectedRevision: input.request.expected_revision,
        })
        return {
          schema: INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA,
          lane: this.toIntakeLane(this.lanes.intake, saved),
        }
      }
      case 'topic': {
        const saved = await this.lanes.topic.updateSettings({
          tenantId: input.tenantId,
          userId: input.userId,
          settings: input.request.changes,
          expectedRevision: input.request.expected_revision,
        })
        return {
          schema: INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA,
          lane: this.toTopicLane(this.lanes.topic, saved),
        }
      }
      case 'rating': {
        const saved = await this.lanes.rating.updateSettings({
          tenantId: input.tenantId,
          userId: input.userId,
          settings: input.request.changes,
          expectedRevision: input.request.expected_revision,
        })
        return {
          schema: INBOUND_EMAIL_EXPERT_SETTINGS_SCHEMA,
          lane: this.toRatingLane(this.lanes.rating, saved),
        }
      }
    }
  }

  private toIntakeLane(
    lane: InboundEmailExpertLaneADependency,
    settings: EmailGateLaneASettings
  ): InboundEmailExpertIntakeLane {
    const effectiveValues = lane.getEffectiveSettings(settings)
    return {
      lane: 'intake',
      revision: lane.getConfigHash(effectiveValues),
      config_version: lane.getConfigVersion(),
      values: settings,
      effective_values: effectiveValues,
      defaults: lane.getDefaultSettings(),
      editable_fields: [...INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS],
      read_only_fields: [...INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS],
    }
  }

  private toTopicLane(
    lane: InboundEmailExpertLaneBDependency,
    settings: EmailGateLaneBSettings
  ): InboundEmailExpertTopicLane {
    const effectiveValues = lane.getEffectiveSettings(settings)
    return {
      lane: 'topic',
      revision: lane.getConfigHash(effectiveValues),
      config_version: lane.getConfigVersion(),
      values: settings,
      effective_values: effectiveValues,
      defaults: lane.getDefaultSettings(),
      editable_fields: [...INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS],
      read_only_fields: [...INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS],
    }
  }

  private toRatingLane(
    lane: InboundEmailExpertLaneDDependency,
    settings: EmailGateLaneDSettings
  ): InboundEmailExpertRatingLane {
    const effectiveValues = lane.getEffectiveSettings(settings)
    return {
      lane: 'rating',
      revision: lane.getConfigHash(effectiveValues),
      config_version: lane.getConfigVersion(),
      values: settings,
      effective_values: effectiveValues,
      defaults: lane.getDefaultSettings(),
      editable_fields: [...INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS],
      read_only_fields: [...INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS],
    }
  }
}

export const inboundEmailExpertSettingsService = new InboundEmailExpertSettingsService()
