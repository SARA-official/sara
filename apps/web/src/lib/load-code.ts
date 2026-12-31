const PAUSES_MS = [500, 1_500, 4_000, 10_000]

/**
 * Loads a part of the app that is not in the page's first code. A phone loses its connection for
 * moments; without another try one lost file would take the whole page down when the part is opened.
 * After the last try the failure stands: then the file is gone and only a reload helps.
 */
export async function loadCode<T>(load: () => Promise<T>): Promise<T> {
  for (const pause of PAUSES_MS) {
    try {
      return await load()
    } catch {
      await new Promise((resolve) => setTimeout(resolve, pause))
    }
  }
  return load()
}
