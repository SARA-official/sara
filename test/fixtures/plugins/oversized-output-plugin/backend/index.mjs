export const handlers = {
  'test.health': async () => ({ data: 'x'.repeat(262_145) }),
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.stdout.write(JSON.stringify(await testHealth()))
}
