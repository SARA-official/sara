const path = require('node:path')
const { createServer } = require('vite')

async function start() {
  const server = await createServer({
    configFile: path.resolve(__dirname, 'vite.config.ts'),
  })
  await server.listen()
  server.printUrls()
}

start().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
