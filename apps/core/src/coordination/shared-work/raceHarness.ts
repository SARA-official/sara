import type { SharedWorkClaimResult } from './contracts'

/** Test-only race seam. Productive claim implementations remain behind the atomic action port. */
export async function runTwoClaimerRace(
  claim: (employeeId: string) => Promise<SharedWorkClaimResult>,
  employeeIds: readonly [string, string]
): Promise<readonly [SharedWorkClaimResult, SharedWorkClaimResult]> {
  return Promise.all([claim(employeeIds[0]), claim(employeeIds[1])])
}
