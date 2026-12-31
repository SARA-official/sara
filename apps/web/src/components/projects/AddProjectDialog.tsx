'use client';

import { useState, useEffect } from 'react';
import { useTranslations } from 'next-intl';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTrigger,
} from '@/design-system';
import { createProject, getTenantId, ProjectStatus } from '@/lib/api/projects';
import { ProjectFormFields } from './ProjectFormFields';
import styles from './projects.module.css';

interface AddProjectDialogProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSuccess?: () => void;
}

export function AddProjectDialog({
  open: controlledOpen,
  onOpenChange: setControlledOpen,
  onSuccess,
}: AddProjectDialogProps) {
  const t = useTranslations('boards.projects');
  const [open, setOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [tenantId, setTenantId] = useState<string | null>(null);

  const [formData, setFormData] = useState({
    name: '',
    description: '',
    status: 'planning' as ProjectStatus,
    start_date: '',
    target_end_date: '',
    actual_end_date: '',
  });

  // Handle controlled/uncontrolled state
  const isControlled = controlledOpen !== undefined;
  const actualOpen = isControlled ? controlledOpen : open;
  const setActualOpen = isControlled ? setControlledOpen! : setOpen;

  // Fetch tenant ID on mount
  useEffect(() => {
    const fetchTenantId = async () => {
      const id = await getTenantId();
      setTenantId(id);
    };
    fetchTenantId();
  }, []);

  // Reset form when dialog opens
  useEffect(() => {
    if (actualOpen) {
      setFormData({
        name: '',
        description: '',
        status: 'planning',
        start_date: '',
        target_end_date: '',
        actual_end_date: '',
      });
      setError(null);
      setFieldErrors({});
    }
  }, [actualOpen]);

  // Check if form is valid for submit button
  const isFormValid = () => {
    return formData.name.trim();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Validate before submit
    const errors: Record<string, string> = {};

    if (!formData.name.trim()) {
      errors.name = t('form.nameRequired');
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    if (!tenantId) {
      setError(t('add.noTenant'));
      return;
    }

    setIsSaving(true);
    setError(null);
    setFieldErrors({});

    try {
      await createProject({
        tenant_id: tenantId,
        name: formData.name.trim(),
        description: formData.description.trim() || null,
        status: formData.status,
        start_date: formData.start_date || null,
        target_end_date: formData.target_end_date || null,
        actual_end_date: formData.actual_end_date || null,
      });

      setActualOpen(false);
      onSuccess?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('add.failed'));
    } finally {
      setIsSaving(false);
    }
  };

  // Clear field error when user starts typing
  const clearFieldError = (field: string) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const newErrors = { ...prev };
        delete newErrors[field];
        return newErrors;
      });
    }
  };

  const dialogContent = (
    <DialogContent title={t('add.title')} description={t('add.description')} closeLabel={t('close')}>
      <form id="add-project-form" onSubmit={handleSubmit} className={styles.form}>
        <ProjectFormFields
          idPrefix="add"
          data={formData}
          disabled={isSaving}
          error={error}
          nameError={fieldErrors.name}
          onChange={(change) => {
            setFormData({ ...formData, ...change });
            if ('name' in change) clearFieldError('name');
          }}
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="neutral" disabled={isSaving}>
              {t('cancel')}
            </Button>
          </DialogClose>
          <Button type="submit" loading={isSaving} disabled={!isFormValid()}>
            {t('add.submit')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );

  if (isControlled) {
    return (
      <Dialog open={controlledOpen} onOpenChange={setControlledOpen!}>
        {dialogContent}
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger>{t('add.open')}</DialogTrigger>
      {dialogContent}
    </Dialog>
  );
}
