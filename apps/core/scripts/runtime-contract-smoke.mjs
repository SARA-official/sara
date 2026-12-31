import {
  CANONICAL_APPLICATION_ROUTES,
  CHAT_UPLOAD_HARD_MAX_FILE_BYTES,
  resolveCompatibilityRoute,
} from '@sara/contracts'

const workspaceSettings = CANONICAL_APPLICATION_ROUTES.find(
  (route) => route.id === 'workspace.settings'
)

if (workspaceSettings?.path !== '/settings') {
  throw new Error('Bundled contracts are missing the canonical Workspace Settings route')
}

if (CHAT_UPLOAD_HARD_MAX_FILE_BYTES !== 30 * 1024 * 1024) {
  throw new Error('Bundled contracts contain an unexpected upload hard ceiling')
}

const compatibilityResolution = resolveCompatibilityRoute({ pathname: '/settings/ai-unified' })
if (compatibilityResolution?.pathname !== '/operations/object-ai') {
  throw new Error('Bundled contracts cannot resolve a canonical compatibility route')
}

process.stdout.write('Core runtime contracts smoke passed\n')
