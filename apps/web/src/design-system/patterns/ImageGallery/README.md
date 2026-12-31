# ImageGallery: ImageRows and ImageViewer

The pictures of one entry (a chat message) and the full screen viewer over them. Owner's choice 3A, 2026-12-30.

`ImageRows` shows every picture whole, in its own shape. One picture: at most the width of its place and 400 px high.
Several: at most two rows that fill the width, a row at most 260 px high, 6 px between pictures. From the seventh
picture on the sixth place says "+N" and counts the picture under it too. The caller passes `ratio` (width / height)
before the bytes are there, so nothing moves when a picture arrives; while `src` is null the place stays empty. The
caller learns from `onNear` that a picture's place is within 400 px of the visible part, and loads a picture of the
row's size then. The grouping (`imageRowLayout.ts`) follows from the shapes only and is the same at every width.

`ImageViewer` is open while it is mounted. The caller owns `index` and loads the bytes (`src` null shows the spinner,
`failed` a sentence). Swipe, arrow keys and the two buttons page; swipe down, Esc and the button close; pinch and
double tap zoom, and a zoomed picture moves under the finger instead of paging. Dark in both themes. Focus stays
inside and returns to where it was. `caption` replaces the plain name (a link), `meta` is the quiet line under it.

One file of any kind in the file library is `components/dam/DamQuickLook`, not this.
