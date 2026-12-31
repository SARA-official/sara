/**
 * Display names for the folders SARA creates itself ("notes", "chat-uploads"): shown in the UI
 * language; the stored folder name is unchanged.
 */
const SYSTEM_FOLDER_KEYS: Record<string, 'notes' | 'chatUploads'> = {
  notes: 'notes',
  'chat-uploads': 'chatUploads',
}

export function folderDisplayName(
  name: string,
  t: (key: 'systemFolders.notes' | 'systemFolders.chatUploads') => string
): string {
  const key = SYSTEM_FOLDER_KEYS[name]
  return key ? t(`systemFolders.${key}`) : name
}
