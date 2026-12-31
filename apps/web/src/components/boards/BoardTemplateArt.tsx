import styles from './BoardDirectory.module.css'

/** Geometry from the approved Board directory. Artwork inherits the active theme. */
export function BoardTemplateArt({ index }: { index: number }) {
  return (
    <div className={styles.art} aria-hidden="true">
      <svg viewBox="0 0 224 92" fill="currentColor">
        {index === 0 &&
          [0, 1, 2].map((n) => (
            <g key={n} transform={'translate(' + (34 + n * 53) + ' 16)'}>
              <rect width="47" height="83" rx="4" opacity=".1" />
              <circle cx="9" cy="10" r="3" opacity={0.35 + n * 0.17} />
              <rect x="16" y="8" width="23" height="4" rx="2" opacity=".46" />
              {[0, 1].map((m) => (
                <g key={m} transform={'translate(4 ' + (19 + m * (n === 1 ? 34 : 27)) + ')'}>
                  <rect width="39" height={n === 1 ? 29 : 22} rx="3" className={styles.paper} />
                  <rect x="5" y="6" width={26 - m * 6} height="3" rx="1.5" opacity=".32" />
                  <rect x="5" y="13" width={17 + n * 3} height="3" rx="1.5" opacity=".24" />
                  {n === 1 && <rect x="5" y="20" width="12" height="4" rx="2" />}
                </g>
              ))}
            </g>
          ))}
        {(index === 1 || index === 2) && (
          <rect x="36" y="16" width="152" height="88" rx="4" className={styles.paper} />
        )}
        {index === 1 &&
          [0, 1, 2, 3, 4, 5].map((n) => (
            <g key={n}>
              <rect x={45 + 24 * n} y="24" width="12" height="3" rx="1.5" opacity=".3" />
              <rect x={50 + 24 * n} y="32" width="1" height="60" opacity=".1" />
            </g>
          ))}
        {index === 1 &&
          [0, 1, 2].map((n) => (
            <g key={n}>
              <rect
                x={46 + n * 31}
                y={36 + n * 20}
                width={60 + n * 4}
                height="12"
                rx="3"
                opacity={0.35 + n * 0.17}
              />
              <rect
                x={51 + n * 31}
                y={40 + n * 20}
                width="20"
                height="3"
                rx="1.5"
                className={styles.paper}
              />
            </g>
          ))}
        {index === 2 &&
          [0, 1, 2].map((n) => (
            <g key={n} transform={'translate(47 ' + (26 + n * 24) + ')'}>
              <rect width="16" height="16" rx="3" opacity={0.35 + n * 0.17} />
              <rect x="24" y="2" width={42 + n * 5} height="3" rx="1.5" opacity=".3" />
              <rect x="24" y="9" width="26" height="3" rx="1.5" opacity=".3" />
              <rect x="92" y="2" width={39 - n * 4} height="11" rx="3" opacity={0.35 + n * 0.17} />
            </g>
          ))}
        {index === 3 && (
          <g stroke="currentColor">
            <rect
              x="44"
              y="16"
              width="136"
              height="88"
              rx="6"
              strokeDasharray="5 4"
              opacity=".5"
              className={styles.paper}
            />
            <path d="M112 39v24m-12-12h24" strokeWidth="2" strokeLinecap="round" />
          </g>
        )}
      </svg>
    </div>
  )
}
