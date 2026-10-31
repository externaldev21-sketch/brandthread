/**
 * Pure logic for the TikTok-style "one field, email or phone" sign-in step —
 * no RN/Clerk imports, so it's unit-tested directly.
 */

export type IdentifierKind = 'email' | 'phone' | 'invalid';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Loose phone check: optional leading +, at least 7 digits (no digit upper
// bound — only the 20-character cap on the whole entry), spaces/dots/
// dashes/parens allowed as visual separators only. Real validation is
// Clerk's job — this just decides which strategy to try.
const PHONE_RE = /^\+?[0-9()\-.\s]{7,20}$/;
const PHONE_DIGIT_COUNT_RE = /\d/g;

export function detectIdentifierKind(raw: string): IdentifierKind {
  const trimmed = raw.trim();
  if (!trimmed) return 'invalid';
  if (trimmed.includes('@')) return EMAIL_RE.test(trimmed) ? 'email' : 'invalid';
  if (PHONE_RE.test(trimmed)) {
    const digitCount = (trimmed.match(PHONE_DIGIT_COUNT_RE) ?? []).length;
    return digitCount >= 7 ? 'phone' : 'invalid';
  }
  return 'invalid';
}

/** Normalizes a phone-shaped identifier toward E.164 (strips visual separators, keeps a leading +). */
export function normalizePhoneNumber(raw: string): string {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/[^0-9]/g, '');
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Clerk's Expo/React clients expose their loaded environment through this
 * internal getter (also used by Expo's own resource cache). Keep the SDK
 * boundary here; missing settings must never advertise unsupported phone OTP.
 */
export function phoneSignInEnabled(clerk: unknown): boolean {
  const client = clerk as {
    __internal_environment?: {
      userSettings?: { attributes?: { phone_number?: {
        enabled?: boolean; used_for_first_factor?: boolean; first_factors?: string[];
      } } };
    };
  } | null | undefined;
  const phone = client?.__internal_environment?.userSettings?.attributes?.phone_number;
  return phone?.enabled === true && phone.used_for_first_factor === true &&
    phone.first_factors?.includes('phone_code') === true;
}

/** Never reveal phone formatting/digit groups or the full local part of a short email. */
export function maskSignInIdentifier(raw: string): string {
  const identifier = raw.trim();
  const at = identifier.indexOf('@');
  if (at > 0) return `${identifier[0]}***${identifier.slice(at)}`;
  const digits = identifier.replace(/\D/g, '');
  return digits.length >= 2 ? `•••• •• ${digits.slice(-2)}` : '•••• ••';
}

/**
 * Best-effort detection that a Clerk error means "phone sign-in isn't
 * enabled for this instance" rather than a real per-attempt failure (bad
 * number, rate limit, network). This is a heuristic over the error
 * shape, as a safety net if the instance configuration changes mid-attempt.
 */
export function isPhoneStrategyUnsupportedError(err: { code?: string; message?: string; longMessage?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = (err.code ?? '').toLowerCase();
  if (code === 'strategy_for_user_invalid' || code === 'form_identifier_not_allowed') return true;
  const text = `${err.message ?? ''} ${err.longMessage ?? ''}`.toLowerCase();
  return text.includes('phone') && (text.includes('not enabled') || text.includes('disabled') || text.includes('not supported') || text.includes('not available'));
}
