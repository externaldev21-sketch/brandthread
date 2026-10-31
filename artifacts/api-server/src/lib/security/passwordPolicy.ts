/** Clerk password errors are user-correctable, not provider outages. */
const messages: Record<string, string> = {
  form_password_pwned: "That password has appeared in a data breach. Choose a different one.",
  form_password_not_strong_enough: "Choose a stronger password. Avoid common words and passwords.",
  form_password_strength_insufficient: "Choose a stronger password. Avoid common words and passwords.",
  form_password_validation_failed: "Choose a stronger password. Avoid common words and passwords.",
  form_password_length_too_short: "Use at least 8 characters.",
  form_password_size_in_bytes_exceeded: "This password is too long. Choose a shorter one.",
};

export function passwordPolicyMessage(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  type PasswordError = { code?: unknown; message?: unknown; longMessage?: unknown };
  const e = error as PasswordError & { errors?: PasswordError[] };
  for (const item of [...(Array.isArray(e.errors) ? e.errors : []), e]) {
    if (typeof item?.code !== "string" || !item.code.startsWith("form_password_")) continue;
    if (messages[item.code]) return messages[item.code];
    for (const reason of [item.longMessage, item.message]) {
      if (typeof reason === "string" && reason.trim()) return reason.trim().slice(0, 500);
    }
    return "That password was rejected. Choose a different one.";
  }
  return null;
}
