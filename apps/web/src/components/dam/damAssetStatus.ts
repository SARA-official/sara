const lifecycleKeys = {
  uploading: 'lifecycle.uploading',
  uploaded: 'lifecycle.uploaded',
  ingesting: 'lifecycle.ingesting',
  processing: 'lifecycle.processing',
  ready: 'lifecycle.ready',
  failed: 'lifecycle.failed',
  deleted: 'lifecycle.deleted',
} as const

export function assetLifecycleKey(status: string) {
  return Object.prototype.hasOwnProperty.call(lifecycleKeys, status)
    ? lifecycleKeys[status as keyof typeof lifecycleKeys]
    : 'lifecycle.unknown'
}
