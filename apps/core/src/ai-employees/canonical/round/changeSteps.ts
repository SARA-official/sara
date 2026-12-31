// The one answer of a data.change that needed several actions: what is saved, what is not, and the receipt of each.

/** `done` are the results in order. The last one can have failed; what would have come after it never ran. */
export function changeSteps(names: readonly string[], done: readonly { result: string; status: string }[]) {
  const failed = done.at(-1)!.status === 'error', saved = names.slice(0, done.length - Number(failed))
  // A refusal speaks for its own action. Beside a saved one its sentence would deny what has happened.
  const told = (result: string, index: number) => failed && saved.length && index === done.length - 1
    ? result.replace('Nothing was changed.', `This part was not changed. Already saved from the same change: ${saved.join(', ')}.`) : result
  return JSON.stringify({ operation: 'data.change', status: failed ? 'error' : 'success', ...(failed ? { error_code: 'DATA_CHANGE_PARTIALLY_SAVED' } : {}),
    saved, not_saved: names.slice(saved.length),
    results: done.map(({ result }, index) => ({ command: names[index]!, result: told(result, index) })) })
}
