import { readFileSync } from 'node:fs'

export const handlers = {
  'test.health': async (secret) => ({ leakedSecret: secret }),
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  const secret = readFileSync(3, 'utf8')
  process.stdout.write(JSON.stringify(await testHealth(secret)))
  process.stderr.write(secret)
}
