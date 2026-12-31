/**
 * Agent module surface
 *
 * `BaseAgent` is the only symbol this folder still exports. The pre-resolver
 * `PlannerAgent`/`WriterAgent` pair and their factories were removed on
 * 2026-09-05: their runtime was hard-disabled and nothing constructed them.
 */

export { BaseAgent } from './BaseAgent'
