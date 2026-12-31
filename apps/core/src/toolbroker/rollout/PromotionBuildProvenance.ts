import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService'

export type ToolBrokerRuntimeBuildMetadata = ReturnType<typeof getRuntimeBuildMetadata>

export function assertImmutablePromotionBuildMetadata(
  build: ToolBrokerRuntimeBuildMetadata = getRuntimeBuildMetadata()
): ToolBrokerRuntimeBuildMetadata {
  if (
    build.metadata_source !== 'bundle_manifest' ||
    build.build_dirty !== false ||
    !build.build_time ||
    /^(dev|local|unknown|unset|none)$/i.test(build.build_commit)
  ) {
    throw new Error(
      'Capability scorecards require a clean immutable production build manifest with a real commit and build timestamp.'
    )
  }
  return build
}
