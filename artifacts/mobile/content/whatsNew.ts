/**
 * "What's new" release notes, shown once in a sheet after an update.
 *
 * To announce a release: replace `id` with a new value (the app version is a
 * good choice) and rewrite `items`. Everyone who saw an older id gets the
 * sheet once, the next time they land on a home tab. A fresh install never
 * sees it: there is nothing "new" on day one. Keep it to what shipped, 3–5
 * items, one short line each.
 */
import type { Feather } from '@expo/vector-icons';

export interface WhatsNewItem {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  body: string;
  audience?: 'buyer' | 'seller' | 'all';
}

export interface WhatsNewNotes {
  id: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW: WhatsNewNotes = {
  id: '1.0.0',
  items: [
    { icon: 'hash', title: 'Welcome to Brandthread', body: 'Discover independent fashion brands and their latest collections.' },
    { icon: 'shopping-bag', title: 'Shop your favorites', body: 'Explore products, follow brands, and track your orders.', audience: 'buyer' },
    { icon: 'package', title: 'Build your store', body: 'List products, manage orders, and connect with customers.', audience: 'seller' },
    { icon: 'volume-2', title: 'Sale sound', body: 'Choose whether new orders play a sound in Notifications.', audience: 'seller' },
  ],
};

export function whatsNewForAudience(notes: WhatsNewNotes, audience: 'buyer' | 'seller'): WhatsNewNotes {
  return { ...notes, items: notes.items.filter(item => !item.audience || item.audience === 'all' || item.audience === audience) };
}
