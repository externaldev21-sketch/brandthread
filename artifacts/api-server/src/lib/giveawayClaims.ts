export const GIVEAWAY_CLAIM_HOURS = 72;
export function giveawayClaimDeadline(winner: { claimDeadlineAt?: Date | null; createdAt: Date }): Date {
  return winner.claimDeadlineAt ?? new Date(winner.createdAt.getTime() + GIVEAWAY_CLAIM_HOURS * 3_600_000);
}
export function canRedrawGiveawayWinner(winner: {
  status: string; claimedAt?: Date | null; shippedAt?: Date | null; claimDeadlineAt?: Date | null; createdAt: Date;
}, now = new Date()): boolean {
  return winner.status === "active" && !winner.claimedAt && !winner.shippedAt && now >= giveawayClaimDeadline(winner);
}
