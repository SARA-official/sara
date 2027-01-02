// Report the serving build without changing the registered workspace routes or their authorization.
import type { FastifyInstance } from 'fastify'
import { isLoopbackPeer } from '../plugins/internal-service/guard'
import { withDemoPublicOrigin } from '../utils/publicUrls'
import { isHotApi } from './demoHot'

export function registerDemoHotIngress(api: FastifyInstance) {
  if (!isHotApi) return
  api.addHook('onRequest', (request, reply, done) => {
    reply.header('X-Sara-Demo-Track', 'hot')
    reply.header('X-Sara-Demo-Release', process.env.BUILD_COMMIT!)
    // Caddy preserves Host and sets both forwarding fields. Never derive an origin from an
    // arbitrary header or change the configured URL for workers and direct internal calls.
    const { host, 'x-forwarded-host': forwarded, 'x-forwarded-proto': protocol } = request.raw.headers
    if (isLoopbackPeer(request.raw.socket.remoteAddress) && protocol === 'https' && host === forwarded) {
      switch (host?.toLowerCase()) {
        case 'demo.hosted-sara.example':
        case 'demo.hosted-sara.example:443':
          return withDemoPublicOrigin('https://demo.hosted-sara.example', done)
        case 'dev.hosted-sara.example':
        case 'dev.hosted-sara.example:443':
          return withDemoPublicOrigin('https://dev.hosted-sara.example', done)
      }
    }
    done()
  })
}
