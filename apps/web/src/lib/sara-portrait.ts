/**
 * One content-addressed SARA portrait URL for every first-party surface.
 * The full SHA-256 in the filename is the immutable asset version; change the filename whenever
 * the bytes change, and never append query-string cache busters.
 */
export const SARA_PORTRAIT_SRC: string | null =
  '/sara-portrait.9817f3093c9335c73c676d7070274d8d1a16c5d3d7bf1394cb011815c40289cf.jpg'

/**
 * SARA thinking, in the framing of the portrait: she looks up to the right, holds that look and looks
 * back at the reader. All times are seconds. The holding part runs forth and back and ends on the
 * picture it begins with, so it repeats without a cut for as long as she thinks. The still is that look.
 */
export const SARA_THINKING_CLIP = {
  src: '/sara-thinking.3b76c42ec32ad6cd0a3a9a14fb16d6cd598f578687902aaaf62738a78a1b3e57.mp4',
  still:
    '/sara-thinking-still.9ce39a33ad39434574e09be6cf8221f62dc1163bffe2c149ac9955890b363c72.jpg',
  holdFrom: 56 / 30,
  holdTo: 132 / 30,
  /** Short scenes: she keeps her look and blinks. They begin and end on the held picture. */
  blinks: [
    { from: 132 / 30, to: 196 / 30 },
    { from: 196 / 30, to: 286 / 30 },
    { from: 286 / 30, to: 349 / 30 },
    { from: 349 / 30, to: 411 / 30 },
  ],
  /** She moves her head and looks around. */
  move: { from: 411 / 30, to: 509 / 30 },
  /** She looks at the reader for a second and then there again. */
  glance: { from: 509 / 30, to: 614 / 30 },
  /** Where in the glance she looks at the reader. */
  faces: { from: 528 / 30, to: 558 / 30 },
  /** The way back to the reader. Before it lie spare frames of the same look, for a late jump. */
  backFrom: 638 / 30,
} as const

/**
 * SARA looking at what lies on the left of her (seen from the reader). Built like the clip above. She holds
 * this look for as long as a step takes, so the holding part keeps her head still: when it lifted her chin
 * and lowered it again, she nodded every 3.6 s, in time with the things that fly to her.
 */
export const SARA_LOOKING_CLIP = {
  src: '/sara-looking.cba050b3b3dff5616afcbcdd45594f45e257dfa3ffe1db660bc70c5bc5935e9b.mp4',
  still: '/sara-looking-still.e5598e8af65d760d6aa0bce9542ea97f260b02d34f21456fd081978e2d3b979b.jpg',
  holdFrom: 80 / 30,
  holdTo: 152 / 30,
  /** Short scene: she keeps her look and blinks. It begins and ends on the held picture. */
  blinks: [{ from: 152 / 30, to: 212 / 30 }],
  /** She blinks and moves her head a little. */
  move: { from: 212 / 30, to: 278 / 30 },
  /** She looks at the reader for a second and then there again. */
  glance: { from: 278 / 30, to: 418 / 30 },
  /** Where in the glance she looks at the reader. */
  faces: { from: 308 / 30, to: 338 / 30 },
  /** The way back to the reader. Before it lie spare frames of the same look, for a late jump. */
  backFrom: 430 / 30,
} as const

/**
 * SARA writing the answer. It begins with the portrait itself, so it can start from the reader at once,
 * and draws back until her hands on the keys are seen. The rest runs forth and back for as long as she writes.
 */
export const SARA_TYPING_CLIP = {
  src: '/sara-typing.7ad75d453c5ee08bfc2ca5bd4470123ba31e26815cfdc2ced113baf4184964f5.mp4',
  still: '/sara-typing-still.eb0f6f3320db43b400cdb66e819f540b14d11b721c3220522f26cfa60247282d.jpg',
  holdFrom: 57 / 30,
  holdTo: 184 / 30,
} as const
