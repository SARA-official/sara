/** Validate self-authored JSON at the repository write boundary. Provider raw
 * data and free-form model logs keep their existing, unrestricted contracts. */
export function jsonColumn<T>(validate: (value: unknown) => value is T): (value: unknown) => T {
  return (value: unknown): T => {
    if (!validate(value)) throw new Error('Invalid JSON column value')
    return value
  }
}
