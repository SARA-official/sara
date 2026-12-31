import { standardEmployeeSeedService } from '../services/StandardEmployeeSeedService'

async function main() {
  const tenantId = process.argv[2]
  if (!tenantId) {
    console.error('Usage: tsx src/seeds/seed-standard-team.ts <tenant_id>')
    process.exit(1)
  }

  const summary = await standardEmployeeSeedService.seedForTenant(tenantId)
  console.log(JSON.stringify(summary, null, 2))
}

main().catch((error) => {
  console.error('Failed to seed standard team:', error)
  process.exit(1)
})
