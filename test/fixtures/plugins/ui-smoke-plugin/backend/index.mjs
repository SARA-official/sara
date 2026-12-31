export const handlers = {
  'api.ui': async () => ({ ok: true }),
}

export const ui = handlers['api.ui']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.stdout.write(JSON.stringify(await ui()))
}
