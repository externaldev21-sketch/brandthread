import { parseShareLink } from '@/lib/shareLinks';

/** Universal @handle links need rewriting before Expo Router resolves screens. */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  if (!/^(?:https?:\/\/[^/?#]+)?\/@/i.test(path)) return path;
  return parseShareLink(path)?.href ?? path;
}
