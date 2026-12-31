'use client'

import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

import { DEFAULT_PHONE_FOOTER_STYLE, writePhoneFooterStyle, type PhoneFooterStyle } from '@/lib/phone-footer-style'

interface PhoneFooterStyleValue {
  style: PhoneFooterStyle
  setStyle: (style: PhoneFooterStyle) => void
}

const PhoneFooterStyleContext = createContext<PhoneFooterStyleValue>({
  style: DEFAULT_PHONE_FOOTER_STYLE,
  setStyle: () => undefined,
})

export function PhoneFooterStyleProvider({ initialStyle, children }: { initialStyle: PhoneFooterStyle; children: ReactNode }) {
  const [style, setStyle] = useState(initialStyle)
  const value = useMemo<PhoneFooterStyleValue>(
    () => ({
      style,
      setStyle: (next) => {
        writePhoneFooterStyle(next)
        setStyle(next)
      },
    }),
    [style]
  )
  return <PhoneFooterStyleContext.Provider value={value}>{children}</PhoneFooterStyleContext.Provider>
}

export function usePhoneFooterStyle(): PhoneFooterStyleValue {
  return useContext(PhoneFooterStyleContext)
}
