export const handlers = {
  'test.health': async () => ({ message: 'hello', ok: true }),
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.stdout.write(JSON.stringify(await testHealth()))
}
