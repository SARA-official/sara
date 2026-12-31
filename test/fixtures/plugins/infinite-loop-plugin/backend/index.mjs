export const handlers = {
  'test.health': async () => new Promise(() => undefined),
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.on('SIGTERM', () => undefined)
  setInterval(() => undefined, 1000)
}
