import { friendlyError } from './friendlyError';

/** Keep non-API error compatibility while making API failures safe for UI copy. */
export function errorMessageOr(error: unknown, fallback: string): string {
  const value = error as { message?: unknown; status?: unknown } | null | undefined;
  const message = value?.message;
  if (typeof value?.status === 'number' || (typeof message === 'string' && /^API \d{3}:/.test(message))) {
    return friendlyError(error, fallback);
  }
  return message === null || message === undefined ? fallback : String(message);
}
