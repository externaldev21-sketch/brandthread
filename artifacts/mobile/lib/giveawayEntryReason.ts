/** Seller-facing explanations; no birth dates or age bands are exposed. */
export function giveawayEntryReason(reason: string | null | undefined): string {
  const labels: Record<string, string> = {
    age: 'Age requirement not met: confirmed 18+ required.',
    under_age: 'Age requirement not met: confirmed 18+ required.',
    seller: 'The sponsor cannot enter.',
    blocked: 'Blocked account.',
    inactive_account: 'Inactive account.',
    not_following: 'Not following the sponsor.',
    no_comment: 'Required comment missing.',
    spam_comment: 'Comment does not qualify.',
  };
  return reason ? labels[reason] ?? 'Entry does not qualify.' : 'Entry does not qualify.';
}
