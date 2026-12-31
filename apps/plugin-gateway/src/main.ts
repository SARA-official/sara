import { FileAssetSource } from './assets'
import { HttpCoreAuthorityClient } from './authority'
import { GatewayConfigError, loadGatewayConfig } from './config'
import { createJsonLogger } from './log'
import { createPluginGateway } from './server'

/**
 * Process entry point. Configuration comes from the environment only; any problem refuses startup
 * with exit code 78 (EX_CONFIG) and a message naming keys, never values.
 */
const main = async (): Promise<void> => {
  const logger = createJsonLogger((line) => process.stdout.write(line))
  let config
  try {
    config = loadGatewayConfig(process.env)
  } catch (error) {
    if (error instanceof GatewayConfigError) {
      process.stderr.write(`${error.message}\n`)
      process.exit(78)
    }
    throw error
  }

  const gateway = createPluginGateway(config, {
    authority: new HttpCoreAuthorityClient(
      config.coreBaseUrl,
      config.limits.coreTimeoutMs,
      config.coreToken
    ),
    assets: new FileAssetSource(config.assetRoot),
    logger,
  })

  const stop = (signal: string): void => {
    logger.log('info', 'signal_received', { signal })
    void gateway.drain().then(({ forced }) => process.exit(forced ? 1 : 0))
  }
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))

  const address = await gateway.listen()
  logger.log('info', 'listening', {
    host: address.address,
    port: address.port,
    public_origin: config.publicOrigin,
  })
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Plugin gateway failed to start: ${error instanceof Error ? error.name : 'unknown error'}\n`
  )
  process.exit(1)
})
