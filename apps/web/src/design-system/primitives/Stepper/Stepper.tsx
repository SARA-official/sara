import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './Stepper.module.css'

/**
 * Where one step of a run stands. `failed` is its own state rather than a tone: a step that broke
 * is not a step that is still to come, and the two must not read alike.
 */
export type StepperStepState = 'done' | 'current' | 'pending' | 'failed'

export interface StepperStep {
  /** The step's name, as the surface words it. */
  label: React.ReactNode
  state: StepperStepState
  /**
   * The state in words ("läuft", "fertig"). The bar's colour is never the only cue, so a surface
   * that shows the strip to a reader passes the word it uses for each state.
   */
  stateLabel?: string
}

export interface StepperProps extends BasePrimitiveProps {
  /** Accessible name of the strip; the steps themselves are its list items. */
  label: string
  steps: readonly StepperStep[]
}

/**
 * A run's steps as one strip: a bar and a name per step, the step the run is in marked as current.
 *
 * It is a status, not a control — nothing here is clicked. It is still in the tab order, because a
 * reader on a keyboard has no other way to reach the step a background run is in: each step takes
 * focus, `aria-current="step"` names the running one, and the state word travels in the accessible
 * name so the colour of a bar is never the only thing saying what happened.
 *
 * Built for SPEC chat-media-tools 2026-10-09 §4(b) (build plan T9), which asked for one shared
 * stepper rather than a strip inside a single feature.
 */
export const Stepper = React.forwardRef<HTMLOListElement, StepperProps>(function Stepper(
  { label, steps, className, ...props },
  ref
) {
  return (
    <ol
      {...props}
      ref={ref}
      aria-label={label}
      className={cn(styles.root, className)}
      style={
        { '--sara-stepper-columns': String(Math.max(steps.length, 1)) } as React.CSSProperties
      }
    >
      {steps.map((step, index) => {
        /* A list item takes no name from its content, so the state word travels in `aria-label`
           whenever both halves are strings — that is what a screen reader announces on focus, and
           what makes the bar's colour never the only cue. A node label keeps the word in the text
           instead, hidden from sight and read in browse mode. */
        const name =
          typeof step.label === 'string' && step.stateLabel
            ? `${step.label}: ${step.stateLabel}`
            : undefined
        return (
          <li
            key={index}
            className={styles.step}
            data-state={step.state}
            aria-current={step.state === 'current' ? 'step' : undefined}
            aria-label={name}
            tabIndex={0}
          >
            <span className={styles.bar} aria-hidden="true" />
            <span className={styles.label}>
              {step.label}
              {!name && step.stateLabel ? (
                <span className={styles.stateWord}> {step.stateLabel}</span>
              ) : null}
            </span>
          </li>
        )
      })}
    </ol>
  )
})
