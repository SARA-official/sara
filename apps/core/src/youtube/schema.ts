import { z } from 'zod';
/** Arguments extend connected_system_read without exposing tenant, owner, priority or a write action. */
export const youtubeRequestSchema = z.object({
    urls: z.array(z.string().min(1).max(2048)).min(1).optional(),
    outputs: z.array(z.enum(['summary', 'details', 'list', 'checklist', 'task_candidates', 'comparison'])).optional(),
    language_preferences: z.array(z.string().min(2).max(35)).optional(),
    refresh: z.boolean().optional(),
}).strict();
