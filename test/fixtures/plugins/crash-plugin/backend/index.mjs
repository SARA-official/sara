export const handlers = {
  'test.health': async () => {
    process.exitCode = 23
    throw new Error('fixture crash')
  },
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.exit(23)
}
