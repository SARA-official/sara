'use client'

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

import { DEFAULT_CHAT_WAIT_STYLE, writeChatWaitStyle, type ChatWaitStyle } from '@/lib/chat-wait-style'

interface ChatWaitStyleValue {
  style: ChatWaitStyle
  setStyle: (style: ChatWaitStyle) => void
}

const ChatWaitStyleContext = createContext<ChatWaitStyleValue>({
  style: DEFAULT_CHAT_WAIT_STYLE,
  setStyle: () => undefined,
})

export function ChatWaitStyleProvider({ initialStyle, children }: { initialStyle: ChatWaitStyle; children: ReactNode }) {
  const [style, setStyle] = useState(initialStyle)
  const value = useMemo<ChatWaitStyleValue>(
    () => ({
      style,
      setStyle: (next) => {
        writeChatWaitStyle(next)
        setStyle(next)
      },
    }),
    [style]
  )
  return <ChatWaitStyleContext.Provider value={value}>{children}</ChatWaitStyleContext.Provider>
}

export function useChatWaitStyle(): ChatWaitStyleValue {
  return useContext(ChatWaitStyleContext)
}
