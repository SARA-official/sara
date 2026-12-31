// Process identity comes from the launcher before dotenv. Keep dispatch decisions
// in queues, and physical PostgreSQL connection checks in demoHotDatabase.ts.
import { getCapturedRootManagedRuntimeIdentity } from './runtimeEnvironment'

const identity = getCapturedRootManagedRuntimeIdentity()
export const isHotApi = identity.processName === 'sara-core-demo-hot'
export const isHotWorker = identity.processName === 'sara-core-worker-demo-hot-chat'
export const isDemoHot = isHotApi || isHotWorker
export const hotSocketUrl = 'unix:///var/lib/sara-demo-hot-redis/socket/redis.sock'
export const hotChatQueue = 'queue.demo.hot.ai_employee.chat'

if (isDemoHot && (identity.runtimeEnvironment !== 'demo' || !process.env.REDIS_URL || process.env.REDIS_URL === hotSocketUrl ||
    !/^[1-9]\d*$/.test(process.env.SARA_HOT_GENERATION ?? '') ||
    !/^[a-f0-9]{40}$/.test(process.env.BUILD_COMMIT ?? '') ||
    process.env.SARA_DEMO_REQUEST_CHAT_EXECUTION_ENABLED !== 'false' ||
    process.env.SARA_CORE_API_ONLY !== String(isHotApi) ||
    process.env.SARA_WORKER_PROCESS_ENABLED !== String(isHotWorker) ||
    process.env.SARA_WORKER_ENABLED_QUEUES !== (isHotWorker ? 'ai_employee_chat' : '') ||
    (isHotApi && (process.env.PORT !== '3121' || process.env.HOST !== '127.0.0.1')))) {
  throw new Error('DEMO_HOT_RUNTIME_BINDING_INVALID')
}
