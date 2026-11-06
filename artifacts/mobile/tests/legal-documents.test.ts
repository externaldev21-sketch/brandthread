import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));

import {
  IS_DRAFT, LEGAL_ALL_DOCUMENT_ORDER, LEGAL_DOCUMENTS, LEGAL_DOCUMENT_ORDER, LEGAL_OPEN_ITEMS, LEGAL_VERSION,
} from '../content/legal';
import { hasAcceptedCurrentTerms } from '../lib/legalConsent';

const read = (path: string) => readFileSync(resolve(__dirname, '..', path), 'utf8');
const text = (id: keyof typeof LEGAL_DOCUMENTS) =>
  LEGAL_DOCUMENTS[id].sections.flatMap((s) => [s.title, ...(s.paragraphs ?? []), ...(s.bullets ?? [])]).join('\n');

describe('legal documents (single source)', () => {
  it('defines Terms, Community Guidelines and Privacy Policy with routes', () => {
    expect(LEGAL_DOCUMENT_ORDER).toEqual(['terms', 'privacy', 'guidelines']);
    // Same relative order as the five-document switcher.
    expect(LEGAL_ALL_DOCUMENT_ORDER.filter((id) => LEGAL_DOCUMENT_ORDER.includes(id))).toEqual(LEGAL_DOCUMENT_ORDER);
    expect(LEGAL_DOCUMENTS.terms.route).toBe('/terms');
    expect(LEGAL_DOCUMENTS.privacy.route).toBe('/privacy');
    expect(LEGAL_DOCUMENTS.guidelines.route).toBe('/community-guidelines');
    for (const id of LEGAL_DOCUMENT_ORDER) {
      expect(LEGAL_DOCUMENTS[id].sections.length).toBeGreaterThan(5);
    }
  });

  it('is clearly marked as a draft pending legal review', () => {
    expect(IS_DRAFT).toBe(true);
    expect(LEGAL_OPEN_ITEMS.length).toBeGreaterThan(0);
    for (const id of LEGAL_DOCUMENT_ORDER) {
      expect(LEGAL_DOCUMENTS[id].reviewNotice).toMatch(/pending review/i);
    }
    expect(LEGAL_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}(\.\d+)?$/);
  });

  it('covers the marketplace specifics in the Terms', () => {
    const terms = text('terms');
    expect(terms).toMatch(/5% of item prices after discounts plus shipping, never tax/);
    expect(terms).toContain("Stripe's standard processing fee (2.9% + 30¢ for US cards)");
    expect(terms).toMatch(/3 days after carrier-confirmed or buyer-confirmed delivery/);
    expect(terms).toContain('Adding tracking alone does not release payment');
    expect(terms).toMatch(/If a drop is cancelled, fails to reach production.*full refund/);
    expect(terms).toMatch(/Manufacturers and freelancers/);
    expect(terms).toMatch(/zero tolerance for objectionable content/);
    expect(terms).toMatch(/Settings → Delete account/);
  });

  it('describes moderation and in-app deletion in the Privacy Policy', () => {
    const privacy = text('privacy');
    expect(privacy).toMatch(/Settings → Delete account/);
    expect(privacy).toMatch(/held and shown only to you until a moderator reviews it/);
    expect(privacy).toMatch(/Face ID, Touch ID or fingerprint/);
  });

  it('explains reporting, blocking, muted words and enforcement in the Guidelines', () => {
    const guidelines = text('guidelines');
    for (const phrase of ['Report anything', 'Block anyone', 'Mute words', 'within 24 hours', 'Suspension', 'Permanent ban', 'Appeals']) {
      expect(guidelines).toContain(phrase);
    }
  });

  it('renders every screen from the single source', () => {
    expect(read('app/terms.tsx')).toContain('<LegalDocument docId="terms" />');
    expect(read('app/privacy.tsx')).toContain('<LegalDocument docId="privacy" />');
    expect(read('app/community-guidelines.tsx')).toContain('<LegalDocument docId="guidelines" />');
  });
});

describe('agreement at sign-up', () => {
  it('shows Instagram-style terms before the account exists and records agreement on "I agree"', () => {
    const onboarding = read('app/onboarding.tsx');
    const steps = read('components/onboarding/steps/AccountSteps.tsx');
    expect(steps).toContain("Agree to Brandthread's terms and policies");
    for (const route of ["'/terms'", "'/privacy'", "'/community-guidelines'"]) expect(steps).toContain(route);
    expect(steps).toContain("label: 'I agree'");
    // Email, Apple and Google all pass through the terms step, which remembers the agreement.
    expect(onboarding).toContain('void rememberPendingConsent();');
    expect(onboarding).not.toContain('agreedToTerms');
    const consent = read('components/legal/LegalConsent.tsx');
    const notice = consent.slice(consent.indexOf('export function LegalContinueNotice'));
    expect(notice).toContain('By continuing you agree to our');
    for (const route of ["'/terms'", "'/privacy'", "'/community-guidelines'"]) expect(notice).toContain(route);
    expect(notice).not.toContain('accessibilityRole="checkbox"');
    expect(notice).not.toContain('<Modal');
  });

  it('records agreement for every signed-in account', () => {
    const layout = read('app/_layout.tsx');
    expect(layout).toContain('<LegalAcceptanceGate />');
    expect(read('components/legal/LegalAcceptanceGate.tsx')).toContain('api.auth.acceptLegal(');
  });

  it('treats only the current (or newer) version as accepted', () => {
    expect(hasAcceptedCurrentTerms(LEGAL_VERSION, LEGAL_VERSION)).toBe(true);
    expect(hasAcceptedCurrentTerms('2026-09-23', LEGAL_VERSION)).toBe(false);
    expect(hasAcceptedCurrentTerms('2026-01-01', '2026-09-23')).toBe(false);
    expect(hasAcceptedCurrentTerms('2026-09-23.2', '2026-09-23')).toBe(true);
    expect(hasAcceptedCurrentTerms(null, LEGAL_VERSION)).toBe(false);
  });
});

describe('carrier-delay disclosures', () => {
  it.each(['terms', 'refund-policy', 'seller-agreement'] as const)('explains the same limited exception in %s', id => {
    const copy = text(id);
    expect(copy).toContain('15 days from payment');
    expect(copy).toContain('180 days from payment');
    expect(copy).toContain('60 days from payment');
    expect(copy).toMatch(/not-received claim/);
    expect(copy).toContain('still in transit or out for delivery');
    expect(copy).toContain('one five-day extension');
    expect(copy).toMatch(/original item deadline/);
    expect(copy).toMatch(/not five days from (your |the )?claim/);
    expect(copy).toMatch(/delivery failure or return to sender during the extension/);
    expect(copy).toContain('without waiting for the extension to end');
    expect(copy).toContain('refunded automatically if still undelivered after the extended deadline, even if the claim has closed');
    expect(copy).toMatch(/no carrier scans/);
    expect(copy).toMatch(/Open payment disputes can pause automatic refunds/);
    expect(copy).toMatch(/statutory/);
  });
});
