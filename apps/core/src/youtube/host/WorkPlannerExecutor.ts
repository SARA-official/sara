import type { Kysely } from 'kysely';
import type { WorkPlannerNodeExecutor, WorkPlannerNodeExecutionContext } from '../../workplanner/EmailRetrievalWorkPlannerNodeExecutor';
import type { WorkPlannerNodeExecutionResult, WorkPlannerNodeType } from '../../workplanner/types';
export const YOUTUBE_NODE_OPERATIONS = ['youtube.import', 'youtube.analyze', 'youtube.publish'] as const;
/** Native WorkPlanner extension. No independent worker, scheduler or competing run-state machine. */
export class YouTubeWorkPlannerExecutor implements WorkPlannerNodeExecutor {
    constructor(private readonly db: Kysely<any>) { }
    supports(type: WorkPlannerNodeType, input: Record<string, unknown>): boolean {
        return YOUTUBE_NODE_OPERATIONS.includes(input.operation as typeof YOUTUBE_NODE_OPERATIONS[number]) &&
            ((type === 'provider_live_read' && input.operation === 'youtube.import') ||
                (type === 'answer_synthesis' && input.operation === 'youtube.analyze') ||
                (type === 'final_pack' && input.operation === 'youtube.publish'));
    }
    async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
        const { getYouTubeRuntime } = await import('./runtime');
        return getYouTubeRuntime(this.db).workflow.execute(context);
    }
    async resume(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> { return this.execute(context); }
}
