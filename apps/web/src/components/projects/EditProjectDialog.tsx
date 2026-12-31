'use client';

import { useState, useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { Button, Dialog, DialogClose, DialogContent, DialogFooter } from '@/design-system';
import { updateProject, ProjectStatus } from '@/lib/api/projects';
import { ProjectFormFields } from './ProjectFormFields';
import styles from './projects.module.css';

interface Project {
  id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  start_date: string | null;
  target_end_date: string | null;
  actual_end_date: string | null;
}

interface EditProjectDialogProps {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (updates: Partial<Project>) => void;
}

export function EditProjectDialog({
  project,
  open,
  onOpenChange,
  onSave,
}: EditProjectDialogProps) {
  const t = useTranslations('boards.projects');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const [formData, setFormData] = useState({
    name: project.name,
    description: project.description || '',
    status: project.status,
    start_date: project.start_date ? project.start_date.split('T')[0] : '',
    target_end_date: project.target_end_date ? project.target_end_date.split('T')[0] : '',
    actual_end_date: project.actual_end_date ? project.actual_end_date.split('T')[0] : '',
  });

  // Update form data when project changes
  useEffect(() => {
    setFormData({
      name: project.name,
      description: project.description || '',
      status: project.status,
      start_date: project.start_date ? project.start_date.split('T')[0] : '',
      target_end_date: project.target_end_date ? project.target_end_date.split('T')[0] : '',
      actual_end_date: project.actual_end_date ? project.actual_end_date.split('T')[0] : '',
    });
    setError(null);
    setFieldErrors({});
  }, [project]);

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

    setIsSaving(true);
    setError(null);
    setFieldErrors({});

    try {
      const updates: Partial<Project> = {
        name: formData.name.trim(),
        description: formData.description.trim() || null,
        status: formData.status,
        start_date: formData.start_date || null,
        target_end_date: formData.target_end_date || null,
        actual_end_date: formData.actual_end_date || null,
      };

      await updateProject(project.id, updates);
      onSave(updates);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('edit.failed'));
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={t('edit.title')} description={t('edit.description')} closeLabel={t('close')}>
        <form id="edit-project-form" onSubmit={handleSubmit} className={styles.form}>
          <ProjectFormFields
            idPrefix="edit"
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
              {t('edit.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
