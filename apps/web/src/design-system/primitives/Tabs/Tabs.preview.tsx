import { Tabs, TabsContent, TabsList, TabsTrigger } from './Tabs'
import styles from './Tabs.module.css'

const variants = ['line', 'enclosed'] as const
const sizes = ['xs', 'sm', 'md', 'lg'] as const

export interface TabsPreviewItem {
  content: React.ReactNode
  label: React.ReactNode
  value: string
}

export interface TabsPreviewProps {
  disabledLabel: React.ReactNode
  items: readonly TabsPreviewItem[]
}

export function TabsPreview({ disabledLabel, items }: TabsPreviewProps) {
  const defaultValue = items[0]?.value

  return (
    <div className={styles.previewGrid}>
      {variants.flatMap((variant) =>
        sizes.map((size) => (
          <div className={styles.previewPanel} key={`${variant}-${size}`}>
            <Tabs variant={variant} size={size} defaultValue={defaultValue}>
              <TabsList>
                {items.map((item) => (
                  <TabsTrigger key={item.value} value={item.value}>
                    {item.label}
                  </TabsTrigger>
                ))}
                <TabsTrigger value="disabled" disabled>
                  {disabledLabel}
                </TabsTrigger>
              </TabsList>
              {items.map((item) => (
                <TabsContent key={item.value} value={item.value}>
                  {item.content}
                </TabsContent>
              ))}
            </Tabs>
          </div>
        ))
      )}
    </div>
  )
}
