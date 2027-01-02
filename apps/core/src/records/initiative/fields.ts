// The fields of an initiative (project) that can be set when it is created, beside name and definition.
import { initiativeUpdateSchema } from '../../ai-employees/canonical/tools/executor/initiativeUpdate'

const { hat_id, start_date, target_date, end_date, notes, priority, risk_level } = initiativeUpdateSchema.shape
export const initiativeCreateFields = { hat_id, start_date, target_date, end_date, notes, priority, risk_level }
export const INITIATIVE_CREATE_NAMES = Object.keys(initiativeCreateFields) as (keyof typeof initiativeCreateFields)[]
