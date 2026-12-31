'use client';

import { useEffect, useRef, useState } from "react";

type Options = {
  thresholdPx?: number;
  focusedThresholdPx?: number;
};

/**
 * Returns true if the on-screen keyboard is likely open.
 *
 * Uses a baseline approach for iOS compatibility:
 * - Tracks baseline visualViewport.height (when keyboard is closed)
 * - Detects keyboard by comparing current vv.height to baseline
 * - Works even when iOS changes window.innerHeight along with vv.height
 *
 * Listens to both visualViewport.resize AND visualViewport.scroll
 * (iOS keyboard transitions often trigger scroll events).
 */
export function useKeyboardOpen(options: Options = {}) {
  const thresholdPx = options.thresholdPx ?? 100;
  const focusedThresholdPx = options.focusedThresholdPx ?? 50;

  const [open, setOpen] = useState(false);
  const baselineVVRef = useRef<number | null>(null);
  const inputFocusedRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;

    const isEditable = (el: EventTarget | null) => {
      if (!el || !(el as Element).tagName) return false;
      const e = el as HTMLElement;
      const tag = e.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        e.isContentEditable
      );
    };

    const measure = () => {
      // cancel pending RAF to avoid jitter
      if (rafRef.current) cancelAnimationFrame(rafRef.current);

      rafRef.current = requestAnimationFrame(() => {
        const vvHeight = vv.height;

        // init baseline
        if (baselineVVRef.current == null) baselineVVRef.current = vvHeight;

        const baseline = baselineVVRef.current;
        const drop = baseline - vvHeight; // how much visible viewport shrank vs baseline

        const keyboardByBaseline = drop > thresholdPx;
        const keyboardWithFocus = inputFocusedRef.current && drop > focusedThresholdPx;

        const nextOpen = keyboardByBaseline || keyboardWithFocus;

        // if keyboard is closed, refresh baseline to adapt to rotations / UI chrome changes
        if (!nextOpen) baselineVVRef.current = Math.max(baseline, vvHeight);

        setOpen(nextOpen);
      });
    };

    const onFocusIn = (e: FocusEvent) => {
      if (!isEditable(e.target)) return;
      inputFocusedRef.current = true;
      measure();
    };

    const onFocusOut = (e: FocusEvent) => {
      if (!isEditable(e.target)) return;
      inputFocusedRef.current = false;

      // iOS can animate keyboard close; measure after a short delay as well
      measure();
      setTimeout(measure, 50);
      setTimeout(measure, 150);
    };

    vv.addEventListener("resize", measure);
    vv.addEventListener("scroll", measure); // important for iOS keyboard behavior
    window.addEventListener("resize", measure);

    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("focusout", onFocusOut);

    measure(); // initial

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      vv.removeEventListener("resize", measure);
      vv.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);

      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("focusout", onFocusOut);
    };
  }, [thresholdPx, focusedThresholdPx]);

  return open;
}
