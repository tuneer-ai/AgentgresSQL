/** What went wrong, as text: an error's message, or the thrown value itself when it has none. */
export function errorMessage(e: unknown): string {
  return String((e as { message?: unknown } | null | undefined)?.message ?? e);
}
