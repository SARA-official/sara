import { createHash } from 'crypto'

export const CORE_ENGINE_SCHEMA_VERSION = '2026-07-13.brd2-v1'

export const CORE_ENGINE_SCHEMA_HASH = createHash('sha256')
  .update(`core_engine_schema:${CORE_ENGINE_SCHEMA_VERSION}`)
  .digest('hex')
  .slice(0, 32)
