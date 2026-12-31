'use client'

import type { ChatResponseChoice } from '@sara/contracts'

import { Button } from '@/design-system'

import styles from './ChoicePills.module.css'

export interface ChoicePillsProps {
  choices: ChatResponseChoice[]
  disabled?: boolean
  onChoose: (value: string) => void
}

/** Typed assistant-authored replies submitted through the same composer path as free text. */
export function ChoicePills({ choices, disabled = false, onChoose }: ChoicePillsProps) {
  if (choices.length === 0) return null

  return (
    <ul className={styles.list} data-chat-response-choices="true">
      {choices.map((choice, index) => (
        <li key={`${index}:${choice.value}`}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => onChoose(choice.value)}
          >
            {choice.label}
          </Button>
        </li>
      ))}
    </ul>
  )
}
