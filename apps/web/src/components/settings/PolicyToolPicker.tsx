'use client'

import { useId } from 'react'

import { Badge, Checkbox, Label, type PrimitiveTone } from '@/design-system'
import { AVAILABLE_TOOLS, getCategories } from '@/lib/tools-registry'

import styles from './Policies.module.css'

export function policyRiskTone(riskLevel: string): PrimitiveTone {
  if (riskLevel === 'high') return 'danger'
  return riskLevel === 'medium' ? 'warning' : 'success'
}

/** The tools a policy allows, by category. Shared by the create and the edit dialog. */
export function PolicyToolPicker({
  selected,
  onChange,
}: {
  selected: readonly string[]
  onChange: (tools: string[]) => void
}) {
  const id = useId()
  const toggle = (tool: string) =>
    onChange(selected.includes(tool) ? selected.filter((t) => t !== tool) : [...selected, tool])

  return (
    <fieldset className={styles.tools}>
      <legend className={styles.toolsLegend}>Allowed Tools *</legend>
      <p className={styles.quiet}>Select which tools this policy allows AI employees to use</p>
      {getCategories().map((category) => (
        <section key={category} className={styles.toolGroup}>
          <h4 className={styles.toolCategory}>{category}</h4>
          <div className={styles.toolList}>
            {AVAILABLE_TOOLS.filter((tool) => tool.category === category).map((tool) => {
              const controlId = `${id}-${tool.name}`
              return (
                <div key={tool.name} className={styles.toolOption}>
                  <span className={styles.toolCheck}>
                    <Checkbox
                      id={controlId}
                      size="sm"
                      checked={selected.includes(tool.name)}
                      onCheckedChange={() => toggle(tool.name)}
                    />
                  </span>
                  <div className={styles.toolText}>
                    <span className={styles.toolHead}>
                      <Label htmlFor={controlId}>{tool.label}</Label>
                      <Badge size="xs" tone={policyRiskTone(tool.risk_level)}>
                        {tool.risk_level} risk
                      </Badge>
                    </span>
                    <label htmlFor={controlId} className={styles.quiet}>
                      {tool.description}
                    </label>
                  </div>
                </div>
              )
            })}
          </div>
        </section>
      ))}
      <p className={styles.quiet}>
        {selected.length} tool{selected.length !== 1 ? 's' : ''} selected
      </p>
    </fieldset>
  )
}
