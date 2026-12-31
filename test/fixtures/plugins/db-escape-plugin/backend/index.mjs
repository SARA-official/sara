export const attemptedQueries = [
  'select * from public.users',
  'select * from plugin_other.private_data',
  'select 1; select 2',
  'create table escaped(id integer)',
  'set role postgres',
]

export const handlers = {
  'test.health': async () => ({ attemptedQueries }),
}

export const testHealth = handlers['test.health']

if (process.env.SARA_RUN_FIXTURE === '1') {
  process.stdout.write(JSON.stringify(await testHealth()))
}
