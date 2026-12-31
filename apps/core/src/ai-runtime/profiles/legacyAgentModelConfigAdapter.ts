import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getProviderModelCapability } from '../capabilities'
import type { ResolvedRuntimeProfile, RuntimeProfileLike } from './types'

type LegacyAgentModelRow = {
  agent_id: string
  provider: string
  model: string
  temperature: number | null
  max_tokens: number | null
  json_mode: boolean
}

export async function resolveLegacyAgentRuntimeProfile(
  input: {
    tenantId: string
    agentId: string
  },
  db: Kysely<Database> = getDatabase()
): Promise<ResolvedRuntimeProfile | null> {
  const result = await sql<LegacyAgentModelRow>`
    SELECT
      config.agent_id,
      config.provider,
      config.model,
      config.temperature,
      config.max_tokens,
      config.json_mode
    FROM agent_model_config AS config
    INNER JOIN agent AS agent
      ON agent.id = config.agent_id
    WHERE config.agent_id = ${input.agentId}
      AND agent.tenant_id = ${input.tenantId}
    LIMIT 1
  `.execute(db)

  const row = result.rows[0]
  if (!row?.model) {
    return null
  }

  // Legacy rows remain provider-qualified. Falling back by model ID alone can
  // silently attach a same-named model to a different provider/protocol.
  const capability = getProviderModelCapability({ provider: row.provider, model: row.model })

  if (!capability) {
    return null
  }

  const profile: RuntimeProfileLike = {
    id: `legacy:${row.agent_id}`,
    tenant_id: input.tenantId,
    profile_key: `legacy.agent.${row.agent_id}`,
    label: `Legacy agent model ${row.model}`,
    description: 'Converted from agent_model_config at runtime.',
    provider: capability.provider,
    model: row.model,
    protocol: capability.protocol,
    is_enabled: true,
    is_system: false,
    max_tokens: row.max_tokens,
    temperature: row.temperature,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: row.json_mode ? { type: 'json_object' } : {},
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'auto',
    runtime_flags: { legacy_agent_model_config: true },
    source: 'legacy_agent_model_config',
    persisted_profile_id: null,
  }

  return {
    profile,
    capability,
    source: 'legacy_agent_model_config',
    warnings: [
      {
        code: 'LEGACY_AGENT_MODEL_CONFIG_FALLBACK',
        message: 'No runtime profile binding matched; using legacy agent_model_config.',
      },
    ],
    disabled_parameters: [],
    resolution_trace: [
      {
        step: 'legacy_agent_model_config',
        matched: true,
        reason: `Found legacy model config for agent ${row.agent_id}.`,
      },
    ],
  }
}
