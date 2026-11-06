import { twMerge } from 'tailwind-merge';

import { clsx, type ClassValue } from 'clsx';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** A checkout can be observed by both its confirmation and Stripe webhook. */
export function receivedPaymentsTotal(events: ReadonlyArray<{
  id: string; sampleOrderId?: string | null; type: string; amountCents: number | null;
}>) {
  const received = new Set<string>();
  return events.reduce((sum, item) => {
    if (item.type === 'payment_received' || item.type === 'transfer_paid') {
      const key = item.sampleOrderId ?? item.id;
      if (received.has(key)) return sum;
      received.add(key);
      return sum + (item.amountCents ?? 0);
    }
    return item.type === 'payment_reversed' ? sum - (item.amountCents ?? 0) : sum;
  }, 0);
}
