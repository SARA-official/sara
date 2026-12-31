'use client'

import type * as React from 'react'

import {
  Badge,
  Checkbox,
  EmptyState,
  Field,
  Input,
  RadioGroup,
  RadioGroupItem,
  Switch,
  Table,
  TableBody,
  TableCaption,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  Toast,
  ToastDescription,
  ToastProvider,
  ToastTitle,
  ToastViewport,
} from '@/design-system'
import { SaraIcon } from '@/design-system/icons'
import { AccordionPreview } from '@/design-system/primitives/Accordion/Accordion.preview'
import { AlertDialogPreview } from '@/design-system/primitives/AlertDialog/AlertDialog.preview'
import { SaraLogoPreview } from '@/design-system/primitives/SaraLogo/SaraLogo.preview'
import { AvatarPreview } from '@/design-system/primitives/Avatar/Avatar.preview'
import { BadgePreview } from '@/design-system/primitives/Badge/Badge.preview'
import { ButtonPreview } from '@/design-system/primitives/Button/Button.preview'
import { InfoButtonPreview } from '@/design-system/primitives/InfoButton/InfoButton.preview'
import { CardPreview } from '@/design-system/primitives/Card/Card.preview'
import { CheckboxPreview } from '@/design-system/primitives/Checkbox/Checkbox.preview'
import { ComboboxPreview } from '@/design-system/primitives/Combobox/Combobox.preview'
import { CommandPreview } from '@/design-system/primitives/Command/Command.preview'
import { DialogPreview } from '@/design-system/primitives/Dialog/Dialog.preview'
import { DropdownMenuPreview } from '@/design-system/primitives/DropdownMenu/DropdownMenu.preview'
import { EmptyStatePreview } from '@/design-system/primitives/EmptyState/EmptyState.preview'
import { FieldPreview } from '@/design-system/primitives/Field/Field.preview'
import { InputPreview } from '@/design-system/primitives/Input/Input.preview'
import { LabelPreview } from '@/design-system/primitives/Label/Label.preview'
import { MultiselectPreview } from '@/design-system/primitives/Multiselect/Multiselect.preview'
import { PopoverPreview } from '@/design-system/primitives/Popover/Popover.preview'
import { ProgressPreview } from '@/design-system/primitives/Progress/Progress.preview'
import { RadioGroupPreview } from '@/design-system/primitives/RadioGroup/RadioGroup.preview'
import { ScrollAreaPreview } from '@/design-system/primitives/ScrollArea/ScrollArea.preview'
import { SelectPreview } from '@/design-system/primitives/Select/Select.preview'
import { SeparatorPreview } from '@/design-system/primitives/Separator/Separator.preview'
import { SheetPreview } from '@/design-system/primitives/Sheet/Sheet.preview'
import { SkeletonPreview } from '@/design-system/primitives/Skeleton/Skeleton.preview'
import { SwitchPreview } from '@/design-system/primitives/Switch/Switch.preview'
import { TablePreview } from '@/design-system/primitives/Table/Table.preview'
import { TabsPreview } from '@/design-system/primitives/Tabs/Tabs.preview'
import { TextareaPreview } from '@/design-system/primitives/Textarea/Textarea.preview'
import { ToastPreview } from '@/design-system/primitives/Toast/Toast.preview'
import { TooltipPreview } from '@/design-system/primitives/Tooltip/Tooltip.preview'

import styles from './design-system-preview.module.css'
import type { PreviewCopy, PreviewLocale, PreviewPrimitiveFamily } from './preview-copy'
import { PreviewErrorBoundary } from './preview-error-boundary'

interface PrimitiveSectionsProps {
  copy: PreviewCopy
  errorMode: boolean
  locale: PreviewLocale
  longText: boolean
}

interface PreviewSectionProps {
  children: React.ReactNode
  copy: PreviewCopy
  description?: string
  family: PreviewPrimitiveFamily
  errorActive?: boolean
  resetKey: string
}

function PreviewSection({
  children,
  copy,
  description = copy.variantsAndStates,
  errorActive = false,
  family,
  resetKey,
}: PreviewSectionProps) {
  const id = `primitive-${family.toLocaleLowerCase()}`
  const name = copy.primitiveFamilies[family]

  return (
    <PreviewErrorBoundary
      sectionName={name}
      failureLabel={copy.sectionFailed}
      retryLabel={copy.retrySection}
      resetKey={resetKey}
    >
      <section
        className={styles.primitiveSection}
        aria-labelledby={id}
        data-preview-section={family}
        data-preview-error-family={errorActive ? family : undefined}
      >
        <div className={styles.sectionHeading}>
          <h3 id={id}>{name}</h3>
          <p>{description}</p>
        </div>
        <div className={styles.primitiveCanvas}>{children}</div>
      </section>
    </PreviewErrorBoundary>
  )
}

function ErrorEvidence({ children }: { children: React.ReactNode }) {
  return (
    <div className={styles.errorEvidence} data-preview-error-evidence="true">
      {children}
    </div>
  )
}

export function PrimitiveSections({ copy, errorMode, locale, longText }: PrimitiveSectionsProps) {
  const resetKey = `${locale}-${longText}-${errorMode}`
  const options = [
    { value: 'alpha', label: copy.optionAlpha },
    { value: 'beta', label: copy.optionBeta },
    { value: 'gamma', label: copy.optionGamma },
  ]

  return (
    <div className={styles.primitiveList}>
      <PreviewSection copy={copy} family="SaraIcon" resetKey={resetKey}>
        <div className={styles.iconRow}>
          <span>
            <SaraIcon name="entity.contact" size="lg" decorative /> {copy.avatarName}
          </span>
          <span>
            <SaraIcon name="status.success" size="md" decorative /> {copy.statusRunning}
          </span>
          <button type="button" aria-label={copy.create} className={styles.iconButton}>
            <SaraIcon name="action.create" size="md" decorative />
          </button>
          <span data-preview="sara-icon-thumbs">
            <SaraIcon name="action.thumbsUp" size="xs" label={copy.thumbsUp} />
            <SaraIcon name="action.thumbsDown" size="xs" label={copy.thumbsDown} filled />
          </span>
        </div>
      </PreviewSection>

      <PreviewSection copy={copy} family="Button" resetKey={resetKey}>
        <ButtonPreview
          disabledLabel={copy.disabled}
          iconOnlyAccessibleName={copy.create}
          idleLabel={copy.continue}
          loadingLabel={copy.loading}
          thumbsUpLabel={copy.thumbsUp}
          thumbsDownLabel={copy.thumbsDown}
        />
        <InfoButtonPreview accessibleName={copy.openPopover} disabledAccessibleName={`${copy.openPopover} · ${copy.disabled}`} />
      </PreviewSection>

      <PreviewSection copy={copy} family="Input" errorActive={errorMode} resetKey={resetKey}>
        <InputPreview
          accessibleLabel={copy.inputLabel}
          invalidDescription={copy.inputError}
          invalidDescriptionId="design-system-input-error"
          placeholder={copy.inputPlaceholder}
        />
        {errorMode ? (
          <ErrorEvidence>
            <label htmlFor="design-system-error-input">{copy.inputLabel}</label>
            <Input
              id="design-system-error-input"
              invalid
              aria-describedby="design-system-error-input-message"
              aria-errormessage="design-system-error-input-message"
              placeholder={copy.inputPlaceholder}
            />
            <p id="design-system-error-input-message" role="alert">
              {copy.inputError}
            </p>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Textarea" errorActive={errorMode} resetKey={resetKey}>
        <TextareaPreview
          accessibleLabel={copy.textAreaLabel}
          invalidDescription={copy.inputError}
          invalidDescriptionId="design-system-textarea-error"
          placeholder={copy.textAreaPlaceholder}
        />
        {errorMode ? (
          <ErrorEvidence>
            <label htmlFor="design-system-error-textarea">{copy.textAreaLabel}</label>
            <Textarea
              id="design-system-error-textarea"
              invalid
              aria-describedby="design-system-error-textarea-message"
              aria-errormessage="design-system-error-textarea-message"
              placeholder={copy.textAreaPlaceholder}
            />
            <p id="design-system-error-textarea-message" role="alert">
              {copy.inputError}
            </p>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Label" resetKey={resetKey}>
        <LabelPreview
          controlId="design-system-label-control"
          label={copy.inputLabel}
          requiredText={copy.required}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Field" errorActive={errorMode} resetKey={resetKey}>
        <FieldPreview
          copy={{
            description: copy.inputPlaceholder,
            error: copy.inputError,
            label: copy.inputLabel,
            required: copy.required,
          }}
        />
        {errorMode ? (
          <ErrorEvidence>
            <Field
              invalid
              label={copy.inputLabel}
              description={copy.inputPlaceholder}
              error={copy.inputError}
            >
              <Input />
            </Field>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Checkbox" errorActive={errorMode} resetKey={resetKey}>
        <CheckboxPreview
          uncheckedLabel={copy.checkboxOff}
          checkedLabel={copy.checkboxOn}
          indeterminateLabel={copy.checkboxMixed}
          invalidLabel={copy.invalid}
          disabledLabel={copy.disabled}
          loadingLabel={copy.loading}
        />
        {errorMode ? (
          <ErrorEvidence>
            <label htmlFor="design-system-error-checkbox">
              <Checkbox
                id="design-system-error-checkbox"
                invalid
                aria-describedby="design-system-error-checkbox-message"
              />
              {copy.invalid}
            </label>
            <p id="design-system-error-checkbox-message" role="alert">
              {copy.inputError}
            </p>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="RadioGroup" errorActive={errorMode} resetKey={resetKey}>
        <RadioGroupPreview
          legend={copy.radioLegend}
          invalidLegend={copy.radioInvalid}
          disabledLegend={copy.radioDisabled}
          loadingLegend={copy.radioLoading}
          options={options}
        />
        {errorMode ? (
          <ErrorEvidence>
            <RadioGroup
              invalid
              aria-label={copy.radioInvalid}
              aria-describedby="design-system-error-radio-message"
            >
              <RadioGroupItem value="alpha" aria-label={copy.optionAlpha} />
              <RadioGroupItem value="beta" aria-label={copy.optionBeta} />
            </RadioGroup>
            <p id="design-system-error-radio-message" role="alert">
              {copy.inputError}
            </p>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Switch" errorActive={errorMode} resetKey={resetKey}>
        <SwitchPreview
          offLabel={copy.switchOff}
          onLabel={copy.switchOn}
          invalidLabel={copy.switchInvalid}
          disabledLabel={copy.switchDisabled}
          loadingLabel={copy.switchLoading}
        />
        {errorMode ? (
          <ErrorEvidence>
            <label htmlFor="design-system-error-switch">
              <Switch
                id="design-system-error-switch"
                invalid
                aria-describedby="design-system-error-switch-message"
              />
              {copy.switchInvalid}
            </label>
            <p id="design-system-error-switch-message" role="alert">
              {copy.inputError}
            </p>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Dialog" resetKey={resetKey}>
        <DialogPreview
          triggerLabel={copy.openDialog}
          title={copy.dialogTitle}
          description={copy.dialogDescription}
          body={copy.dialogBody}
          continueLabel={copy.continue}
          closeLabel={copy.close}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="AlertDialog" resetKey={resetKey}>
        <AlertDialogPreview
          triggerLabel={copy.delete}
          title={copy.alertTitle}
          verb={copy.delete}
          target={copy.tableRowTitle}
          consequence={copy.alertConsequence}
          cancelLabel={copy.cancel}
          confirmLabel={copy.confirm}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Sheet" resetKey={resetKey}>
        <SheetPreview
          triggerLabel={copy.openSheet}
          title={copy.sheetTitle}
          description={copy.sheetDescription}
          searchLabel={copy.inputLabel}
          applyLabel={copy.apply}
          closeLabel={copy.close}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Popover" resetKey={resetKey}>
        <PopoverPreview
          triggerLabel={copy.openPopover}
          options={options.map((option) => option.label)}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Tooltip" resetKey={resetKey}>
        <TooltipPreview
          accessibleLabel={copy.tooltipLabel}
          visibleLabel={copy.tooltipLabel}
          content={copy.tooltipContent}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="DropdownMenu" resetKey={resetKey}>
        <DropdownMenuPreview
          usageGuidance={copy.variantsAndStates}
          triggerLabel={copy.openMenu}
          menuLabel={copy.menuLabel}
          editLabel={copy.edit}
          copyLabel={copy.copy}
          copyDescription={copy.copyDescription}
          deleteLabel={copy.delete}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Toast" errorActive={errorMode} resetKey={resetKey}>
        <ToastPreview
          providerLabel={copy.toastProvider}
          viewportLabel={copy.toastViewport}
          title={copy.toastTitle}
          description={copy.toastDescription}
          actionLabel={copy.undo}
          actionAltText={copy.undoAlt}
          closeLabel={copy.close}
        />
        {errorMode ? (
          <ErrorEvidence>
            <ToastProvider label={copy.toastProvider} duration={60_000}>
              <Toast
                defaultOpen
                role="alert"
                variant="destructive"
                data-stacked="true"
                data-preview-toast-error="true"
              >
                <SaraIcon name="status.error" size="md" className="sara-toast__icon" decorative />
                <div className="sara-toast__text" data-has-description="true">
                  <ToastTitle>{copy.sectionFailed}</ToastTitle>
                  <ToastDescription>{copy.inputError}</ToastDescription>
                </div>
              </Toast>
              <ToastViewport label={copy.toastViewport} />
            </ToastProvider>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Badge" errorActive={errorMode} resetKey={resetKey}>
        <BadgePreview label={copy.badge} runningLabel={copy.statusRunning} />
        {errorMode ? (
          <ErrorEvidence>
            <Badge tone="danger" variant="danger" role="status">
              {copy.sectionFailed}
            </Badge>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Card" resetKey={resetKey}>
        <CardPreview
          cardTitle={copy.cardTitle}
          cardDescription={copy.cardDescription}
          sectionTitle={copy.sectionTitle}
          sectionDescription={copy.sectionDescription}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Table" errorActive={errorMode} resetKey={resetKey}>
        <TablePreview
          caption={copy.tableCaption}
          titleHeader={copy.tableTitle}
          statusHeader={copy.tableStatus}
          rowTitle={copy.tableRowTitle}
          rowStatus={copy.tableRowStatus}
          dangerStatus={copy.tableDangerStatus}
          emptyTitle={copy.emptyTitle}
          emptyDescription={copy.emptyDescription}
          emptyAction={<button type="button">{copy.create}</button>}
        />
        {errorMode ? (
          <ErrorEvidence>
            <Table>
              <TableCaption>{copy.tableCaption}</TableCaption>
              <TableHeader>
                <TableRow>
                  <TableHead>{copy.tableTitle}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody
                emptyColumnCount={1}
                emptyState={{
                  state: 'failure',
                  title: copy.sectionFailed,
                  description: copy.inputError,
                  errorCode: 'PREVIEW-TABLE-FAILURE',
                }}
              />
            </Table>
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="EmptyState" errorActive={errorMode} resetKey={resetKey}>
        <EmptyStatePreview
          title={copy.emptyTitle}
          description={copy.emptyDescription}
          actionLabel={copy.create}
        />
        {errorMode ? (
          <ErrorEvidence>
            <EmptyState
              state="failure"
              title={copy.sectionFailed}
              description={copy.inputError}
              errorCode="PREVIEW-EMPTY-FAILURE"
            />
          </ErrorEvidence>
        ) : null}
      </PreviewSection>

      <PreviewSection copy={copy} family="Skeleton" resetKey={resetKey}>
        <SkeletonPreview loadingLabel={copy.loading} />
      </PreviewSection>

      <PreviewSection copy={copy} family="Progress" resetKey={resetKey}>
        <ProgressPreview
          determinateLabel={copy.progressLabel}
          determinateStatus={copy.progressStatus}
          indeterminateLabel={copy.progressIndeterminate}
          indeterminateStatus={copy.progressWaiting}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="SaraLogo" resetKey={resetKey}>
        <SaraLogoPreview />
      </PreviewSection>

      <PreviewSection copy={copy} family="Avatar" resetKey={resetKey}>
        <AvatarPreview
          firstName="Alex"
          placeholderLabel={copy.avatarPlaceholder}
          adjacentName={copy.avatarName}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Separator" resetKey={resetKey}>
        <SeparatorPreview
          metadata={copy.separatorMetadata}
          regionLabel={copy.separatorRegion}
          records={copy.separatorRecords}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Tabs" resetKey={resetKey}>
        <TabsPreview
          disabledLabel={copy.tabsDisabled}
          items={[
            {
              value: 'overview',
              label: copy.tabOverview,
              content: copy.tabOverviewContent,
            },
            {
              value: 'evidence',
              label: copy.tabEvidence,
              content: copy.tabEvidenceContent,
            },
            {
              value: 'activity',
              label: copy.tabActivity,
              content: copy.tabActivityContent,
            },
          ]}
        />
      </PreviewSection>

      <PreviewSection
        copy={copy}
        family="Select"
        errorActive={errorMode}
        resetKey={resetKey}
        description={copy.selectGuidance}
      >
        <SelectPreview
          accessibleLabel={copy.selectLabel}
          disabledLabel={copy.selectDisabled}
          errorMode={errorMode}
          groupLabel={copy.selectGroup}
          guidance={copy.selectGuidance}
          invalidDescription={copy.selectInvalid}
          invalidDescriptionId="design-system-select-error"
          loadingLabel={copy.selectLoading}
          options={options}
          placeholder={copy.selectPlaceholder}
          sizeLabels={copy.selectSizeLabels}
          stateLabels={copy.selectStateLabels}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Combobox" errorActive={errorMode} resetKey={resetKey}>
        <ComboboxPreview
          emptyMessage={copy.comboboxEmpty}
          errorMessage={copy.comboboxError}
          errorMode={errorMode}
          label={copy.comboboxLabel}
          loadingMessage={copy.comboboxLoading}
          options={[
            { value: 'alex-morgan', label: 'Alex Morgan' },
            { value: 'jordan-lee', label: 'Jordan Lee' },
            { value: 'sam-rivera', label: 'Sam Rivera' },
          ]}
          placeholder={copy.comboboxPlaceholder}
          retryLabel={copy.retry}
          searchLabel={copy.comboboxSearch}
          searchPlaceholder={copy.comboboxSearch}
          stateLabels={copy.comboboxStateLabels}
        />
        <MultiselectPreview />
      </PreviewSection>

      <PreviewSection copy={copy} family="Command" resetKey={resetKey}>
        <CommandPreview
          closeLabel={copy.close}
          commandLabel={copy.commandLabel}
          description={copy.commandDescription}
          emptyLabel={copy.commandEmpty}
          groupLabel={copy.commandGroup}
          items={[
            { label: copy.create, shortcut: 'C', value: 'create' },
            { label: copy.edit, shortcut: 'E', value: 'edit' },
            { label: copy.copy, shortcut: 'R', value: 'copy' },
          ]}
          keyboardHelp={copy.commandKeyboardHelp}
          openLabel={copy.commandOpen}
          resultCountLabel={copy.commandResultCount}
          searchPlaceholder={copy.commandSearch}
          title={copy.commandTitle}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="Accordion" resetKey={resetKey}>
        <AccordionPreview
          singleLabel={copy.accordionSingle}
          multipleLabel={copy.accordionMultiple}
          disabledLabel={copy.accordionDisabled}
          items={[
            {
              value: 'data',
              trigger: copy.accordionQuestionOne,
              content: copy.accordionAnswerOne,
            },
            {
              value: 'persistence',
              trigger: copy.accordionQuestionTwo,
              content: copy.accordionAnswerTwo,
            },
          ]}
        />
      </PreviewSection>

      <PreviewSection copy={copy} family="ScrollArea" resetKey={resetKey}>
        <ScrollAreaPreview
          verticalLabel={copy.scrollVertical}
          horizontalLabel={copy.scrollHorizontal}
          bothLabel={copy.scrollBoth}
          items={Array.from({ length: 12 }, (_, index) => `${copy.tableRowTitle} ${index + 1}`)}
        />
      </PreviewSection>
    </div>
  )
}
