import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('Batch H screen regressions', () => {
  it('shows Void only for active promotional cards', () => {
    expect(source('app/gift-cards-manage.tsx')).toContain("card.status === 'active' && card.promotional");
  });
  it('returns freelancer checkout to the jobs screen', () => {
    const api = source('lib/api.ts');
    const jobs = api.slice(api.indexOf('freelancerJobs: {'));
    expect(jobs).toContain("successUrl: 'brandthread://freelancer-jobs'");
    expect(jobs).toContain("cancelUrl:  'brandthread://freelancer-jobs'");
  });
  it('uses sentence case on jobs and the profile gigs link', () => {
    const jobs = source('app/freelancer-jobs.tsx');
    for (const label of ['Start work', 'Cancel job', 'Check payment', 'My gigs', 'In progress']) {
      expect(jobs).toContain(label);
    }
    expect(source('app/freelancer-profile.tsx')).toContain('>My gigs</Text>');
  });
  it('uses the current gift card settings path', () => {
    expect(source('app/gift-card-buy.tsx')).toContain('giftCardDeliveryCopy(done)');
    expect(source('lib/giftCards.ts')).toContain('Settings and activity → Gift cards');
  });
});
