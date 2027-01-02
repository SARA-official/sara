import type { ReactNode } from 'react'

import { READ_AREAS, type ReadArea, type StageSceneName } from './stage-model'
import styles from './StageScene.module.css'

/**
 * What a step looks like while it runs: one small moving picture per kind of work, drawn on the
 * 44 px of the badge. Motion is CSS only. Without motion every picture shows its last moment.
 */

type Item =
  | 'envelope' | 'card' | 'page' | 'spark'
  | 'bubble' | 'check' | 'sheet' | 'note' | 'file' | 'building' | 'flag' | 'globe'

/** The 14 x 10 px thing a step works on. The same shape lies in the picture and flies to SARA. */
function ItemShape({ item }: { item: Item }) {
  switch (item) {
    case 'envelope':
      return (
        <>
          <rect x="0.7" y="0.7" width="12.6" height="8.9" rx="1.8" />
          <path d="M1.3 1.8 7 5.7l5.7-3.9" />
        </>
      )
    case 'card':
      return (
        <>
          <rect x="0.7" y="0.7" width="12.6" height="8.9" rx="1.8" />
          <circle cx="4.2" cy="3.9" r="1.2" />
          <path d="M2.3 7.5c.4-1.3 3.4-1.3 3.8 0M8.3 3.9h2.7M8.3 6.4h2.7" />
        </>
      )
    case 'page':
      return (
        <>
          <rect x="2.4" y="0.5" width="9.2" height="9.3" rx="1.5" />
          <path d="M4.6 3.4h4.8M4.6 5.6h4.8" />
        </>
      )
    case 'spark':
      return <circle cx="7" cy="5" r="3.4" />
    case 'bubble':
      return <path d="M2.6.7h8.8c1 0 1.9.8 1.9 1.9v3c0 1-.8 1.9-1.9 1.9H6.2L3.3 10V7.5h-.7c-1 0-1.9-.8-1.9-1.9v-3c0-1 .8-1.9 1.9-1.9z" />
    case 'check':
      return (
        <>
          <rect x="0.7" y="0.7" width="12.6" height="8.9" rx="1.8" />
          <path d="m3 5.2 1.5 1.5 2.6-3M8.8 5.4h2.4" />
        </>
      )
    case 'sheet':
      return (
        <>
          <rect x="1.4" y="1.4" width="11.2" height="8.4" rx="1.5" />
          <path d="M1.4 4h11.2M4.4.4v2M9.6.4v2M4.4 6.8h1.2M8.4 6.8h1.2" />
        </>
      )
    case 'note':
      return (
        <>
          <path d="M2.2.6h9.6v6L8.6 9.8H2.2z" />
          <path d="M11.8 6.6H8.6v3.2M4.4 3.2h5M4.4 5.4h2.6" />
        </>
      )
    case 'file':
      return (
        <>
          <path d="M3 .5h5.4L11.4 3.4v6.4H3z" />
          <path d="M8.2.7v2.9h3" />
        </>
      )
    case 'building':
      return (
        <>
          <path d="M2.4 9.8V.8h6v9M8.4 4h3.4v5.8M1 9.8h12" />
          <path d="M4.4 3h1.8M4.4 5.4h1.8M4.4 7.6h1.8" />
        </>
      )
    case 'flag':
      return <path d="M3 10V.6M3 1.2h8.4L9.2 3.6 11.4 6H3" />
    case 'globe':
      return (
        <>
          <circle cx="7" cy="5.2" r="4.6" />
          <path d="M2.4 5.2h9.2M7 .6c-2.6 2.4-2.6 6.8 0 9.2M7 .6c2.6 2.4 2.6 6.8 0 9.2" />
        </>
      )
  }
}

type Scene = Exclude<StageSceneName, 'thinking'>

/** The sign of each area: it lies in the picture and flies to SARA. */
const AREA_ITEM: Record<ReadArea, Item> = {
  state: 'page',
  conversation: 'bubble',
  task: 'check',
  calendar: 'sheet',
  note: 'note',
  file: 'file',
  company: 'building',
  web: 'globe',
  initiative: 'flag',
}

const OWN_ITEM: Partial<Record<Scene, Item>> = {
  sources: 'page',
  knowledge: 'spark',
  contact: 'card',
  contactCreate: 'card',
  mailSearch: 'envelope',
  mailRead: 'page',
}

function flyingItem(scene: Scene): Item {
  return OWN_ITEM[scene] ?? AREA_ITEM[scene.replace(/(Search|Read)$/u, '') as ReadArea]
}

/**
 * What SARA takes out of the step while it runs: one thing after the other comes out from behind the box,
 * flies to her and disappears behind her. A kind of work without a picture of its own sends a spark.
 */
export function StageCatch({ scene }: { scene: Exclude<StageSceneName, 'thinking'> | null }) {
  const item = scene ? flyingItem(scene) : 'spark'
  return (
    <span className={styles.catch} data-item={item}>
      <svg viewBox="0 0 14 10.4">
        <ItemShape item={item} />
      </svg>
    </span>
  )
}

/** A thought on its way from SARA's head to its bubble. */
export function StageThoughtTrail() {
  return (
    <>
      <span className={styles.trail} data-step="1" />
      <span className={styles.trail} data-step="2" />
      <span className={styles.trail} data-step="3" />
    </>
  )
}

const PLACES = [
  [6, 8.5],
  [24, 8.5],
  [6, 25],
  [24, 25],
] as const

function Search({ item }: { item: Item }) {
  return (
    <>
      {PLACES.map(([x, y], index) => (
        <g key={index} transform={`translate(${x} ${y})`}>
          <g className={styles.found} data-place={index + 1}>
            <ItemShape item={item} />
          </g>
        </g>
      ))}
      <g className={styles.lens}>
        <circle className={styles.glass} r="8.6" />
        <path className={styles.handle} d="m6.4 6.4 4.6 4.6" />
      </g>
    </>
  )
}

function Contact({ x }: { x: number }) {
  return (
    <g transform={`translate(${x} 13)`}>
      <rect className={styles.sheet} width="25" height="18" rx="3.4" />
      <circle cx="7.4" cy="6.7" r="2.4" />
      <path d="M3.6 13.8c.6-3.4 7-3.4 7.6 0M14.4 6.7h6.6M14.4 11h4.6" />
    </g>
  )
}

/** One thing is opened: its sheet comes out of a pocket that carries its sign. */
function Read({ item }: { item: Item }) {
  return (
    <>
      <rect className={styles.sheet} x="7.5" y="14" width="29" height="21" rx="3" />
      <g className={styles.letter}>
        <rect className={styles.sheet} x="11.5" y="6" width="21" height="22" rx="2.2" />
        <path className={styles.write} data-step="2" pathLength="1" d="M15.2 10.5h13.6" />
        <path className={styles.write} data-step="3" pathLength="1" d="M15.2 14.5h13.6" />
        <path className={styles.write} data-step="4" pathLength="1" d="M15.2 18.5h8" />
      </g>
      <rect className={styles.pocket} x="7.5" y="22" width="29" height="15" rx="3" />
      <g transform="translate(15 24.5)">
        <ItemShape item={item} />
      </g>
    </>
  )
}

const AREA_PICTURES = Object.fromEntries(
  READ_AREAS.flatMap((area) => [
    [`${area}Search`, () => <Search item={AREA_ITEM[area]} />],
    [`${area}Read`, () => <Read item={AREA_ITEM[area]} />],
  ])
) as Record<`${ReadArea}Search` | `${ReadArea}Read`, () => ReactNode>

const PICTURES: Record<StageSceneName, () => ReactNode> = {
  ...AREA_PICTURES,
  thinking: () => (
    <>
      <circle className={styles.thought} data-step="1" cx="13" cy="22" r="3.1" />
      <circle className={styles.thought} data-step="2" cx="22" cy="22" r="3.1" />
      <circle className={styles.thought} data-step="3" cx="31" cy="22" r="3.1" />
    </>
  ),
  sources: () => (
    <>
      <path d="M22 14.4c-3-2.2-8-2.9-12.6-2.3v18.4c4.6-.6 9.6.1 12.6 2.3 3-2.2 8-2.9 12.6-2.3V12.1C30 11.5 25 12.2 22 14.4zM22 14.4v18.4" />
      <path d="M13 17.6c2-.1 3.9.2 5.6.8M13 22c2-.1 3.9.2 5.6.8M31 17.6c-2-.1-3.9.2-5.6.8M31 22c-2-.1-3.9.2-5.6.8" />
      <path
        className={styles.leaf}
        d="M22 14.4c3-2.2 8-2.9 12.6-2.3v18.4c-4.6-.6-9.6.1-12.6 2.3z"
      />
      <path
        className={styles.leaf}
        data-second=""
        d="M22 14.4c3-2.2 8-2.9 12.6-2.3v18.4c-4.6-.6-9.6.1-12.6 2.3z"
      />
      <g className={styles.seal}>
        <circle cx="33" cy="31.5" r="7" />
        <path d="m29.9 31.7 2.2 2.2 4-4.5" />
      </g>
    </>
  ),
  knowledge: () => (
    <>
      {(
        [
          [10.5, 13],
          [33, 11.5],
          [35, 28.5],
          [21, 35],
          [8.5, 28],
        ] as const
      ).map(([x, y], index) => (
        <g key={index} data-step={index + 1} className={styles.link}>
          <path pathLength="1" d={`M22 22 ${x} ${y}`} />
          <circle cx={x} cy={y} r="2.9" />
        </g>
      ))}
      <circle className={styles.core} cx="22" cy="22" r="4.4" />
    </>
  ),
  contact: () => (
    <g className={styles.deck}>
      <Contact x={9.5} />
      <Contact x={42.5} />
      <Contact x={75.5} />
      <Contact x={108.5} />
    </g>
  ),
  contactCreate: () => (
    <>
      <g transform="translate(8 11.5)">
        <rect className={styles.sheet} width="28" height="20" rx="3.6" />
        <circle className={styles.write} data-step="1" pathLength="1" cx="8.2" cy="7.4" r="2.6" />
        <path
          className={styles.write}
          data-step="2"
          pathLength="1"
          d="M4 15.3c.6-3.8 7.8-3.8 8.4 0"
        />
        <path className={styles.write} data-step="3" pathLength="1" d="M16.2 7.4h7.4" />
        <path className={styles.write} data-step="4" pathLength="1" d="M16.2 12.3h5" />
      </g>
      <g className={styles.seal} data-after-writing="">
        <circle cx="34" cy="31.5" r="7" />
        <path d="M34 28.3v6.4M30.8 31.5h6.4" />
      </g>
    </>
  ),
  mailSearch: () => <Search item="envelope" />,
  mailRead: () => (
    <>
      <path className={styles.flapOpen} d="M8 18.2 22 8.4l14 9.8z" />
      <g className={styles.letter}>
        <rect className={styles.sheet} x="11.5" y="8" width="21" height="22" rx="2.2" />
        <path className={styles.write} data-step="2" pathLength="1" d="M15.2 12.3h13.6" />
        <path className={styles.write} data-step="3" pathLength="1" d="M15.2 16h13.6" />
        <path className={styles.write} data-step="4" pathLength="1" d="M15.2 19.7h8" />
      </g>
      <path
        className={styles.sheet}
        d="M8 18.2v14.3c0 1.5 1.2 2.7 2.7 2.7h22.6c1.5 0 2.7-1.2 2.7-2.7V18.2l-14 9.6z"
      />
      <path className={styles.flapClosed} d="M8 18.2 22 27.8l14-9.6z" />
    </>
  ),
}

export function StageScene({ scene }: { scene: StageSceneName }) {
  return (
    <svg className={styles.scene} viewBox="0 0 44 44" aria-hidden="true">
      {PICTURES[scene]()}
    </svg>
  )
}
