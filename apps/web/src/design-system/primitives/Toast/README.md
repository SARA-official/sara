# Toast

The canonical toast is the live one (tab on the header bar, inverse surface, status in the icon
colour, up to three at a time). It was moved here unchanged from `components/ui`; look and motion
are in `Toast.css`, the DOM and class names are identical.

- `Toaster` renders the store (mount once). `toast.success|info|warning|error|confirmation(...)`
  and `useToast()` are the API; the store is `toast-store.ts` (`@/lib/toast` re-exports it).
- Parts: `ToastProvider`, `ToastViewport`, `Toast`, `ToastTitle`, `ToastDescription`,
  `ToastAction`, `ToastClose`. Variants: default, success, info, warning, destructive, confirmation.
- Errors (`destructive`) get a dismiss X; all others time out. Dismiss copy comes from the
  `notifications` namespace.
- Announcement: Radix live regions, foreground for errors, background otherwise. Reduced-motion
  token overrides keep content visible.
- Known deviation from the 44 px rule: the X and the action keep their live size (owner decision:
  not a pixel changes when a toast moves).
- `ToastQueue.tsx` (`useToastQueue`) is the older bounded-queue helper, kept for compatibility.
