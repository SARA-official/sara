import { createContext, useContext } from 'react'

import type { ChatThreadFolder, ChatThreadPin, ChatThreadPlacement } from '@/lib/api/chat-thread-organization'

/**
 * What the menu of a chat needs from the list of chats, which owns every write to one: the header's menu
 * and the row's menu go through the same state, so they agree about pins, folders and what can be undone.
 * The shell provides its list here; the feature does not know where it comes from.
 */
export interface ChatList {
  /** False while this database has no tables for pins and folders: then there are no such actions. */
  organizationSupported: boolean
  pins: readonly ChatThreadPin[]
  folders: readonly ChatThreadFolder[]
  placements: readonly ChatThreadPlacement[]
  rowActions: { onRename: (id: string, title: string) => void; onRestore: (id: string) => void }
  /** Ends (`shared` true) or starts sharing, and says how it went. */
  onShareThread: (id: string, shared: boolean) => Promise<void>
  /**
   * Archives or deletes a conversation the caller knows by name, loaded in the list or not. A toast offers
   * the undo for as long as it is possible; the conversation being read makes room for a new one.
   */
  onRemoveThread: (id: string, action: 'archived' | 'deleted', title: string) => void
  /** A new folder of the reader's, so that a chat can be filed into it at once; rejects when Core refuses it. */
  createFolder: (name: string) => Promise<{ id: string; name: string }>
  /** Pins or files a conversation; rejects when Core refuses it. */
  organizeThread: (threadId: string, patch: { pinned?: boolean; folder_id?: string | null }) => Promise<void>
}

/** Null outside the chat surface. */
export const ChatListContext = createContext<ChatList | null>(null)
export const useChatList = () => useContext(ChatListContext)
