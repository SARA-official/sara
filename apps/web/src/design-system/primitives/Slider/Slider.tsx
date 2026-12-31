'use client'

import * as SliderPrimitive from '@radix-ui/react-slider'
import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './Slider.module.css'

export interface SliderProps
  extends BasePrimitiveProps, React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root> {
  /**
   * Accessible name of the thumb(s). Radix puts `aria-label` on the root, which assistive
   * technology does not read as the slider; this lands on every thumb. Required in new code.
   */
  thumbLabel?: string
  /** Per-thumb names for range sliders; wins over `thumbLabel`. */
  thumbLabels?: readonly string[]
}

export const Slider = React.forwardRef<React.ElementRef<typeof SliderPrimitive.Root>, SliderProps>(
  ({ className, thumbLabel, thumbLabels, value, defaultValue, ...props }, ref) => {
    const count = (value ?? defaultValue ?? [0]).length
    return (
      <SliderPrimitive.Root
        {...props}
        value={value}
        defaultValue={defaultValue}
        ref={ref}
        className={cn(styles.root, className)}
      >
        <SliderPrimitive.Track className={styles.track}>
          <SliderPrimitive.Range className={styles.range} />
        </SliderPrimitive.Track>
        {Array.from({ length: count }, (_, index) => (
          <SliderPrimitive.Thumb
            key={index}
            className={styles.thumb}
            aria-label={thumbLabels?.[index] ?? thumbLabel ?? props['aria-label']}
          />
        ))}
      </SliderPrimitive.Root>
    )
  }
)
Slider.displayName = 'Slider'
