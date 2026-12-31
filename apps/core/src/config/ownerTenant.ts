// The fixed SARA owner workspace, shared by development knowledge and Planner reporting.
export const SARA_OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'

export const SARA_OWNER_DEEPSEEK_TOKEN_PLAN_NATIVE_MODEL = 'deepseek-v4.1-flash-1214'

export function isOwnerTokenPlanDeepSeekModel(nativeModel: string | null | undefined): boolean {
  return typeof nativeModel === 'string' && nativeModel.startsWith('deepseek-')
}
