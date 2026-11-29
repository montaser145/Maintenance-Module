import { revalidatePath } from "next/cache";

// A route that writes says which pages show what it changed; those pages are
// re-rendered on their next visit. List the page itself and the pages that
// summarize it. Locale segments are not listed: every language is refreshed.

/** Never throws: a failed refresh must not turn a saved change into an error. */
export function invalidatePaths(paths: readonly string[]): void {
  for (const path of paths) {
    try {
      revalidatePath(`/[locale]${path}`, "page");
    } catch (error) {
      console.error("[revalidate] could not refresh", path, error);
    }
  }
}
