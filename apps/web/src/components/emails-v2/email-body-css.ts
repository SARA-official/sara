/**
 * Stylesheet inside the shadow root of the mail body. Nothing from the app reaches in (the shadow
 * boundary stops every selector, `all: initial` stops inheritance), nothing from the mail reaches out.
 * Design tokens are custom properties and pass the boundary on purpose; there is no literal here.
 * The mail keeps the browser's own element defaults, as in a mail client, plus the few rules below.
 */
export const EMAIL_BODY_CSS = `
:host {
  all: initial;
  display: block;
  box-sizing: border-box;
  contain: content;
  overflow-x: auto;
  padding: 0;
  font-family: var(--sara-font-interface);
  font-size: calc(var(--sara-space-3) + var(--sara-space-1) / 2);
  line-height: calc(var(--sara-space-5) + var(--sara-space-1) / 4);
  font-weight: var(--sara-text-body-weight);
  color: hsl(var(--sara-color-text-secondary));
  background: hsl(var(--sara-color-bg-surface));
  overflow-wrap: break-word;
}

.fit {
  overflow: hidden;
}

/* Natural width of the mail, scaled down by the script to fit the host (never up). */
.mail {
  transform-origin: top left;
}

/* Below the scale floor the mail stays wider than the host and scrolls inside the body box only. */
.mail[data-clamped] table {
  max-width: 100%;
}

.mail > :first-child {
  margin-top: 0;
}

.mail > :last-child {
  margin-bottom: 0;
}

img {
  max-width: 100%;
  height: auto;
}

a {
  color: hsl(var(--sara-color-text-link));
}

/* Phone: nested quotes and forwards keep their text width (a mail client's 40 px per level would take a third of 390 px). */
@media (max-width: 767.98px) {
  blockquote {
    margin-inline: var(--sara-space-3) 0 !important;
  }

  blockquote blockquote {
    margin-inline-start: var(--sara-space-2) !important;
  }
}

pre {
  white-space: pre-wrap;
  overflow-x: auto;
}

/* A blocked remote image keeps the box its width and height attributes give it and shows nothing. */
img[data-email-image-blocked] {
  background: hsl(var(--sara-color-bg-surface-subtle));
}

img[data-email-image-blocked]:not([height]) {
  height: 0;
}

/* An inline image whose attachment could not be read. */
[data-email-image-unavailable] {
  display: block;
  padding: var(--sara-space-3) var(--sara-space-4);
  border: var(--sara-border-width-hairline) solid hsl(var(--sara-color-border-default));
  border-radius: var(--sara-radius-md);
  background: hsl(var(--sara-color-bg-surface-subtle));
  color: hsl(var(--sara-color-text-muted));
  font-size: var(--sara-text-body-small-size);
  line-height: var(--sara-text-body-small-line-height);
}
`
