import { loadToolBrokerBaselinePack } from '../toolbroker/rollout/BaselineReplayRegistry'

async function main(): Promise<void> {
  const { pack, content_hash } = await loadToolBrokerBaselinePack()
  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'valid',
        pack_key: pack.pack_key,
        pack_version: pack.pack_version,
        content_hash,
        fixture_count: pack.fixtures.length,
        fixture_keys: pack.fixtures.map(
          (fixture) => `${fixture.fixture_key}@${fixture.fixture_version}`
        ),
      },
      null,
      2
    )}\n`
  )
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
