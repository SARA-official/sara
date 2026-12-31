/**
 * Until: a FOSS installation cannot yet carry out work outside the chat.
 * An internal task removes this file and its users in one change.
 */
export const runsNotAvailable = () => process.env.SARA_DEPLOYMENT_MODE === 'foss'

export const RUNS_NOT_AVAILABLE_CODE = 'AI_EMPLOYEE_RUNS_NOT_AVAILABLE'
