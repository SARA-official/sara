'use client'

import { useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { UserCustomTheme } from '@sara/contracts'
import { Button, Field, Input, SegmentedControl, useToast } from '@/design-system'
import {
  updateAppearancePreferences,
  useAppearancePreferences,
} from '@/design-system/providers/AppearanceSynchronizer'
import { resolveUserTheme, sanitizeUserCustomTheme } from '@/design-system/themes/custom-theme'
import { checkThemeContrast } from '@/design-system/themes/contrast'
import {
  CUSTOM_THEME_EDITABLE_KEYS,
  DEFAULT_THEME_PRESET_ID,
  THEME_PRESETS,
  getBuiltInThemePreset,
  type BuiltInThemePresetId,
  type CustomThemeEditableKey,
  type UserCustomTheme as CatalogueUserCustomTheme,
} from '@/design-system/themes/tokens'
import { useAuth } from '@/lib/supabase/auth-context'

import styles from './CustomThemeEditor.module.css'
import { SelectControl, SettingsGroup } from './shared/SettingsControls'

type EditorMode = 'light' | 'dark'
type RawOverrides = Partial<Record<CustomThemeEditableKey, string>>

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/

interface DraftTheme {
  name: string
  basePresetId: BuiltInThemePresetId
  light: RawOverrides
  dark: RawOverrides
}

interface CustomThemeEditorProps {
  onClose: () => void
}

function initialDraft(customTheme: UserCustomTheme | null): DraftTheme {
  return customTheme
    ? {
        name: customTheme.name,
        basePresetId: customTheme.basePresetId,
        light: { ...customTheme.light },
        dark: { ...customTheme.dark },
      }
    : {
        name: '',
        basePresetId: DEFAULT_THEME_PRESET_ID,
        light: {},
        dark: {},
      }
}

function asCustomTheme(draft: DraftTheme): UserCustomTheme {
  return {
    version: 1,
    name: draft.name.trim(),
    basePresetId: draft.basePresetId,
    light: draft.light as Record<string, string>,
    dark: draft.dark as Record<string, string>,
    updatedAt: new Date().toISOString(),
  }
}

export function CustomThemeEditor({ onClose }: CustomThemeEditorProps) {
  const { user } = useAuth()
  const appearance = useAppearancePreferences()
  const t = useTranslations('settings.appearance.customTheme')
  const appearanceT = useTranslations('settings.appearance')
  const { toast } = useToast()
  const [mode, setMode] = useState<EditorMode>('light')
  const [draft, setDraft] = useState(() => initialDraft(appearance.customTheme))
  const [showValidation, setShowValidation] = useState(false)

  const invalidRoles = useMemo(
    () =>
      CUSTOM_THEME_EDITABLE_KEYS.filter((role) => {
        const value = draft[mode][role]
        return value !== undefined && !HEX_COLOR.test(value)
      }),
    [draft, mode]
  )
  const hasInvalidHex = (['light', 'dark'] as const).some((paletteMode) =>
    Object.values(draft[paletteMode]).some((value) => value !== undefined && !HEX_COLOR.test(value))
  )
  const candidate = useMemo(() => asCustomTheme(draft), [draft])
  const validation = useMemo(() => {
    if (hasInvalidHex || !candidate.name) return null
    const sanitized = sanitizeUserCustomTheme(candidate)
    if (!sanitized.value || sanitized.errors.length > 0) return { ok: false }
    const customTheme = sanitized.value
    return {
      ok:
        checkThemeContrast(resolveUserTheme(customTheme, 'light')).ok &&
        checkThemeContrast(resolveUserTheme(customTheme, 'dark')).ok,
    }
  }, [candidate, hasInvalidHex])
  const preview = useMemo(() => {
    if (!hasInvalidHex) {
      return resolveUserTheme(candidate as unknown as CatalogueUserCustomTheme, mode)
    }
    return getBuiltInThemePreset(draft.basePresetId)[mode]
  }, [candidate, draft.basePresetId, hasInvalidHex, mode])

  const reportFailure = () =>
    toast({
      variant: 'destructive',
      title: appearanceT('saveErrorTitle'),
      description: appearanceT('saveErrorDescription'),
    })

  const changeOverride = (role: CustomThemeEditableKey, value: string) => {
    setShowValidation(false)
    setDraft((current) => ({
      ...current,
      [mode]: { ...current[mode], [role]: value },
    }))
  }

  const resetOverride = (role: CustomThemeEditableKey) => {
    setDraft((current) => {
      const nextMode = { ...current[mode] }
      delete nextMode[role]
      return { ...current, [mode]: nextMode }
    })
  }

  const save = async () => {
    setShowValidation(true)
    if (!candidate.name || hasInvalidHex || !validation?.ok) return
    const result = await updateAppearancePreferences(
      { themePreset: 'custom', customTheme: candidate },
      user?.id ?? null
    )
    if (result.status === 'rolled-back') reportFailure()
  }

  const deleteCustomTheme = async () => {
    const result = await updateAppearancePreferences(
      { themePreset: draft.basePresetId, customTheme: null },
      user?.id ?? null
    )
    if (result.status === 'rolled-back') {
      reportFailure()
      return
    }
    setDraft(initialDraft(null))
    onClose()
  }

  return (
    <SettingsGroup
      padded
      wrapDescription
      titleId="custom-theme-heading"
      title={t('title')}
      description={t('description')}
      headerAction={
        <Button variant="ghost" size="sm" onClick={onClose}>
          {t('close')}
        </Button>
      }
      data-testid="appearance-custom-theme-panel"
    >
      <div className={styles.metaGrid}>
        <Field
          label={t('nameLabel')}
          error={showValidation && !candidate.name ? t('errors.nameRequired') : undefined}
        >
          <Input
            size="sm"
            value={draft.name}
            maxLength={64}
            invalid={showValidation && !candidate.name}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
        </Field>

        <Field label={t('baseLabel')} controlId="custom-theme-base">
          <SelectControl
            value={draft.basePresetId}
            onChange={(value) =>
              setDraft({ ...draft, basePresetId: value as BuiltInThemePresetId })
            }
            options={THEME_PRESETS.map((preset) => ({
              value: preset.id,
              label: appearanceT(`themePresets.${preset.id}.name`),
            }))}
          />
        </Field>
      </div>

      <div className={styles.modes}>
        <SegmentedControl
          size="sm"
          semantics="tablist"
          label={t('modeLabel')}
          value={mode}
          options={(['light', 'dark'] as const).map((editorMode) => ({
            value: editorMode,
            label: t(`modes.${editorMode}`),
            id: `custom-theme-tab-${editorMode}`,
            controls: 'custom-theme-roles',
          }))}
          onValueChange={(value) => setMode(value as EditorMode)}
        />
      </div>

      <div className={styles.editorGrid}>
        <div
          id="custom-theme-roles"
          className={styles.roleList}
          role="tabpanel"
          aria-labelledby={`custom-theme-tab-${mode}`}
        >
          {CUSTOM_THEME_EDITABLE_KEYS.map((role) => {
            const inherited = getBuiltInThemePreset(draft.basePresetId)[mode][role]
            const value = draft[mode][role] ?? inherited
            const invalid = invalidRoles.includes(role)
            return (
              <div key={role} className={styles.roleRow}>
                <label className={styles.roleLabel} htmlFor={`custom-theme-${mode}-${role}`}>
                  {t(`roles.${role}`)}
                </label>
                <div className={styles.roleColor}>
                  <Input
                    type="color"
                    size="sm"
                    value={HEX_COLOR.test(value) ? value : inherited}
                    onChange={(event) => changeOverride(role, event.target.value.toUpperCase())}
                    aria-label={t('pickerLabel', { role: t(`roles.${role}`) })}
                  />
                </div>
                <Input
                  id={`custom-theme-${mode}-${role}`}
                  size="sm"
                  value={value}
                  onChange={(event) => changeOverride(role, event.target.value)}
                  invalid={invalid}
                  aria-describedby={invalid ? `custom-theme-error-${mode}-${role}` : undefined}
                  spellCheck={false}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  disabledLook="dimmed"
                  onClick={() => resetOverride(role)}
                  disabled={draft[mode][role] === undefined}
                >
                  {t('resetColor')}
                </Button>
                {invalid ? (
                  <span id={`custom-theme-error-${mode}-${role}`} className={styles.error}>
                    {t('errors.invalidHex')}
                  </span>
                ) : null}
              </div>
            )
          })}
          <div>
            <Button
              variant="neutral"
              size="sm"
              onClick={() => setDraft({ ...draft, [mode]: {} })}
            >
              {t('resetMode', { mode: t(`modes.${mode}`) })}
            </Button>
          </div>
        </div>

        <aside className={styles.preview} aria-label={t('previewLabel')}>
          <div
            className={styles.previewCanvas}
            style={{ backgroundColor: preview.bgCanvas, color: preview.textPrimary }}
          >
            <div className={styles.previewPanel} style={{ backgroundColor: preview.bgPanel }}>
              <strong>{t('previewTitle')}</strong>
              <span style={{ color: preview.textSecondary }}>{t('previewBody')}</span>
              {/* A picture of a button in the draft colours, not a control. */}
              <span
                className={styles.previewAction}
                style={{
                  backgroundColor: preview.actionPrimary,
                  color: preview.actionPrimaryText,
                }}
              >
                {t('previewAction')}
              </span>
            </div>
          </div>
          <div aria-live="polite">
            {!candidate.name ? null : validation?.ok ? (
              <p className={styles.success}>{t('contrastPassed')}</p>
            ) : validation ? (
              <p className={styles.error}>{t('errors.contrast')}</p>
            ) : null}
          </div>
        </aside>
      </div>

      <div className={styles.actions}>
        {appearance.customTheme ? (
          <Button variant="danger" size="sm" onClick={() => void deleteCustomTheme()}>
            {t('delete')}
          </Button>
        ) : null}
        <Button size="sm" onClick={() => void save()}>
          {t('save')}
        </Button>
      </div>
    </SettingsGroup>
  )
}
