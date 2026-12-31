import { beforeAll } from 'vitest'

import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../../../scripts/validation/integration-database'

const guardEnvironment = { ...process.env }
for (const runtimeKey of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SARA_MIGRATION_DATABASE_URL']) {
  if (guardEnvironment[runtimeKey] === guardEnvironment.TEST_DATABASE_URL) {
    delete guardEnvironment[runtimeKey]
  }
}
const integrationDatabase = assertSafeIntegrationDatabase(guardEnvironment)

beforeAll(async () => {
  await verifyIntegrationDatabaseIdentity(integrationDatabase, guardEnvironment)
})
