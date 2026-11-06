/**
 * Manufacturer Hub service.
 *
 * Persisted manufacturer data always comes from the authenticated shared API.
 * AsyncStorage is used only for explicitly local, unsubmitted quote drafts.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { serviceRequest } from '../lib/serviceConfig';
import {
  Counteroffer,
  Manufacturer,
  ManufacturerReview,
  ManufacturerConversation,
  ManufacturerInvitation,
  ManufacturerRelationship,
  ManufacturerThread,
  ProductionOrder,
  PRODUCTION_STAGES,
  ProductionStageKey,
  Quote,
  QuoteRequest,
  Sample,
  SampleReview,
  SampleRevision,
} from './manufacturerTypes';
import { mapPublicManufacturer } from './manufacturerDirectoryMapper';
import { isPreviewDemoMode, isSellerDevPreview } from '@/lib/devPreview';
import { resolveAccountKey } from '@/lib/accountStorage';
import { getPreviewManufacturer, getPreviewManufacturers } from '@/lib/previewManufacturers';
import { manufacturerCategoryKeys } from '@/lib/manufacturerCategories';

export { mapPublicManufacturer } from './manufacturerDirectoryMapper';

/** Legacy device-wide key; stored per account (first signed-in account claims it). */
const DRAFTS_KEY = 'mfg:local-quote-drafts:v2';
const draftsKey = () => resolveAccountKey(DRAFTS_KEY, 'claim');
// Demo favorites double as the demo seller's manufacturers (relationships).
const previewFavoriteManufacturerIds = new Set<string>(['preview-mfg-porto-knit', 'preview-mfg-okayama-denim', 'preview-mfg-la-garment']);

function now(): string {
  return new Date().toISOString();
}

function localId(): string {
  return `local-draft-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function assertCanonicalManufacturerId(id: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('Choose a manufacturer from the live directory before continuing.');
  }
}

function mapFreshPublicManufacturer(row: any): Manufacturer {
  const orderedPhotos = Array.isArray(row?.photos)
    ? row.photos.filter((photo: unknown): photo is string => typeof photo === 'string')
    : [];
  return mapPublicManufacturer({ ...row, photos: orderedPhotos });
}

async function readDrafts(): Promise<QuoteRequest[]> {
  try {
    const value = await AsyncStorage.getItem(await draftsKey());
    if (!value) return [];
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => item?.isDraft === true) : [];
  } catch {
    throw new Error('Local quote drafts could not be read. You can retry or start a new request.');
  }
}

async function writeDrafts(drafts: QuoteRequest[]): Promise<void> {
  try {
    await AsyncStorage.setItem(await draftsKey(), JSON.stringify(drafts));
  } catch {
    throw new Error('This draft could not be saved on your device.');
  }
}

function parseDays(value: unknown): number {
  return Number(String(value ?? '').match(/\d+/)?.[0] ?? 0);
}

function apiRowToQuoteRequest(row: any): QuoteRequest {
  const statusMap: Record<string, QuoteRequest['status']> = {
    submitted: 'sent',
    quoted: 'quote_received',
  };
  return {
    id: row.id,
    sellerId: row.sellerId ?? '',
    manufacturerId: row.manufacturerId,
    productName: row.productName ?? '',
    status: statusMap[row.status] ?? row.status ?? 'sent',
    quantity: Number(row.quantity ?? 0),
    materials: [],
    colorways: row.colorways ? String(row.colorways).split(',').map((v) => v.trim()).filter(Boolean) : [],
    sizes: [],
    variantQuantities: {},
    hasEmbroidery: false,
    hasWash: false,
    hasHardware: false,
    hasLabels: false,
    customPackaging: false,
    fileIds: [],
    notes: row.notes ?? row.details ?? undefined,
    currentStep: 5,
    isDraft: false,
    sampleRequired: row.type === 'sample',
    submittedAt: row.createdAt,
    createdAt: row.createdAt ?? now(),
    updatedAt: row.updatedAt ?? row.createdAt ?? now(),
  };
}

function apiRowToQuote(row: any): Quote | null {
  if (row.quotedPriceCents == null || !['quoted', 'accepted', 'declined', 'counteroffer_sent'].includes(row.status)) return null;
  const quantity = Number(row.quantity ?? 1);
  const totalEstimateCents = Number(row.quotedPriceCents);
  return {
    id: row.id,
    quoteRequestId: row.id,
    manufacturerId: row.manufacturerId,
    sellerId: row.sellerId ?? '',
    productName: row.productName ?? '',
    quantity,
    unitPriceCents: quantity > 0 ? Math.round(totalEstimateCents / quantity) : totalEstimateCents,
    sampleCostCents: row.type === 'sample' ? totalEstimateCents : 0,
    setupCostCents: 0,
    packagingCostCents: 0,
    shippingEstimateCents: 0,
    totalEstimateCents,
    moq: quantity,
    leadTimeDays: parseDays(row.quotedTurnaround),
    productionDays: parseDays(row.quotedTurnaround),
    paymentTerms: row.notes ?? 'Not provided',
    validUntil: row.quoteValidUntil ?? '',
    status: row.status === 'quoted' ? 'quote_received' : row.status,
    lineItems: [],
    notes: row.notes ?? undefined,
    receivedAt: row.updatedAt ?? row.createdAt ?? now(),
    updatedAt: row.updatedAt ?? row.createdAt ?? now(),
  };
}

export type DirectorySort = 'recommended' | 'newest' | 'experience' | 'rating' | 'moq';

export async function searchManufacturers(opts: {
  query?: string; country?: string; category?: string; moqMax?: number;
  unitPriceMaxCents?: number; leadTimeDaysMax?: number; verifiedOnly?: boolean;
  ratingMin?: number; material?: string; minYears?: number; hasPhotos?: boolean; sort?: DirectorySort;
  /** A "Find a manufacturer" picker key, e.g. 'denim' (lib/manufacturer-flow categories). */
  categoryKey?: string;
  /** One page of the directory (the hub's Brandthread Manufacturers grid). */
  limit?: number; offset?: number;
}): Promise<Manufacturer[]> {
  if (isSellerDevPreview()) {
    if (!isPreviewDemoMode()) return [];
    const query = opts.query?.trim().toLowerCase();
    let results = [...getPreviewManufacturers()];
    if (query) results = results.filter((item) =>
      `${item.name} ${item.city} ${item.country} ${item.specialties.join(' ')}`.toLowerCase().includes(query),
    );
    if (opts.country) results = results.filter((item) => item.country === opts.country);
    if (opts.category) results = results.filter((item) => item.categories.includes(opts.category!) || item.specialties.includes(opts.category!));
    if (opts.categoryKey) results = results.filter((item) => manufacturerCategoryKeys(item).includes(opts.categoryKey!));
    if (opts.minYears !== undefined) results = results.filter((item) => item.yearsInBusiness >= opts.minYears!);
    if (opts.moqMax !== undefined) results = results.filter((item) => item.moq <= opts.moqMax!);
    if (opts.unitPriceMaxCents !== undefined) results = results.filter((item) => item.unitPriceMinCents <= opts.unitPriceMaxCents!);
    if (opts.leadTimeDaysMax !== undefined) results = results.filter((item) => item.leadTimeDays <= opts.leadTimeDaysMax!);
    if (opts.verifiedOnly) results = results.filter((item) => item.isVerified);
    if (opts.ratingMin !== undefined) results = results.filter((item) => item.reviewCount > 0 && item.rating >= opts.ratingMin!);
    if (opts.hasPhotos) results = results.filter((item) => item.galleryUris.length > 0 || !!item.profileImageUri);
    if (opts.material) results = results.filter((item) => item.materials.some((material) => material.toLowerCase().includes(opts.material!.toLowerCase())));
    if (opts.sort === 'newest') results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    else if (opts.sort === 'experience') results.sort((a, b) => b.yearsInBusiness - a.yearsInBusiness);
    else if (opts.sort === 'rating') results.sort((a, b) => b.rating - a.rating);
    else if (opts.sort === 'moq') results.sort((a, b) => a.moq - b.moq);
    if (opts.limit !== undefined) results = results.slice(opts.offset ?? 0, (opts.offset ?? 0) + opts.limit);
    return results;
  }
  const params = new URLSearchParams();
  if (opts.query) params.set('q', opts.query);
  if (opts.country) params.set('country', opts.country);
  if (opts.category) params.set('specialty', opts.category);
  if (opts.categoryKey) params.set('category', opts.categoryKey);
  // Server-side filters keep results complete (no client-side truncation).
  if (opts.minYears) params.set('minYears', String(opts.minYears));
  if (opts.moqMax !== undefined) params.set('maxMoq', String(opts.moqMax));
  if (opts.verifiedOnly) params.set('verified', 'true');
  if (opts.hasPhotos) params.set('hasPhotos', 'true');
  if (opts.sort && opts.sort !== 'recommended') params.set('sort', opts.sort);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.offset) params.set('offset', String(opts.offset));
  const rows = await serviceRequest<any[]>(`/api/manufacturers/public${params.toString() ? `?${params}` : ''}`);
  if (!Array.isArray(rows)) throw new Error('Manufacturer directory returned an invalid response.');
  let results = rows.map(mapFreshPublicManufacturer);
  if (opts.moqMax !== undefined) results = results.filter((item) => item.moq <= opts.moqMax!);
  if (opts.unitPriceMaxCents !== undefined) results = results.filter((item) => item.unitPriceMinCents <= opts.unitPriceMaxCents!);
  if (opts.leadTimeDaysMax !== undefined) results = results.filter((item) => item.leadTimeDays <= opts.leadTimeDaysMax!);
  if (opts.verifiedOnly) results = results.filter((item) => item.isVerified);
  if (opts.ratingMin !== undefined) results = results.filter((item) => item.reviewCount > 0 && item.rating >= opts.ratingMin!);
  return results;
}

export async function getManufacturer(id: string): Promise<Manufacturer | undefined> {
  if (isSellerDevPreview()) {
    return isPreviewDemoMode() ? getPreviewManufacturer(id) : undefined;
  }
  assertCanonicalManufacturerId(id);
  let row: any;
  try {
    row = await serviceRequest<any>(`/api/manufacturers/public/${encodeURIComponent(id)}`, {}, false);
  } catch (error: any) {
    if (error?.status !== 404) throw error;
    // Private manufacturers (e.g. ones this seller invited) are only visible
    // through the seller-scoped partner endpoint.
    row = await serviceRequest<any>(`/api/manufacturers/partners/${encodeURIComponent(id)}`);
  }
  // Public profile requests are intentionally uncached. Preserve the server's
  // array order so a refetch immediately picks up the manufacturer's new lead.
  return row?.id ? mapFreshPublicManufacturer(row) : undefined;
}

/** Matches the server's cap on GET /api/manufacturers/partners?ids=. */
const MANUFACTURER_BATCH_SIZE = 50;

/**
 * Several manufacturer profiles in one request (same shape as
 * `getManufacturer`). Ids the seller can't see are simply missing from the
 * result, so callers should treat it as a lookup, not a 1:1 list.
 */
export async function getManufacturersByIds(ids: string[]): Promise<Manufacturer[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return [];
  if (isSellerDevPreview()) {
    if (!isPreviewDemoMode()) return [];
    return unique.map((id) => getPreviewManufacturer(id)).filter((item): item is Manufacturer => !!item);
  }
  unique.forEach(assertCanonicalManufacturerId);
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += MANUFACTURER_BATCH_SIZE) chunks.push(unique.slice(i, i + MANUFACTURER_BATCH_SIZE));
  const pages = await Promise.all(chunks.map((chunk) => serviceRequest<any[]>(
    `/api/manufacturers/partners?ids=${chunk.map(encodeURIComponent).join(',')}`,
  )));
  return pages.flatMap((rows) => {
    if (!Array.isArray(rows)) throw new Error('Manufacturer profiles returned an invalid response.');
    return rows.filter((row) => row?.id).map(mapFreshPublicManufacturer);
  });
}

export async function getFavoriteManufacturerIds(): Promise<string[]> {
  if (isSellerDevPreview()) {
    return isPreviewDemoMode() ? [...previewFavoriteManufacturerIds] : [];
  }
  const rows = await serviceRequest<Array<{ manufacturerId: string }>>('/api/manufacturers/favorites');
  if (!Array.isArray(rows)) throw new Error('Favorite manufacturers returned an invalid response.');
  return rows.map((row) => row.manufacturerId);
}

export async function favoriteManufacturer(manufacturerId: string): Promise<void> {
  if (isSellerDevPreview()) {
    previewFavoriteManufacturerIds.add(manufacturerId);
    return;
  }
  assertCanonicalManufacturerId(manufacturerId);
  await serviceRequest('/api/manufacturers/favorites', { method: 'POST', body: JSON.stringify({ manufacturerId }) });
}

export async function unfavoriteManufacturer(manufacturerId: string): Promise<void> {
  if (isSellerDevPreview()) {
    previewFavoriteManufacturerIds.delete(manufacturerId);
    return;
  }
  assertCanonicalManufacturerId(manufacturerId);
  await serviceRequest(`/api/manufacturers/favorites/${encodeURIComponent(manufacturerId)}`, { method: 'DELETE' });
}

function previewRelationship(manufacturerId: string, index = 0): ManufacturerRelationship | undefined {
  const manufacturer = getPreviewManufacturer(manufacturerId);
  if (!manufacturer || !previewFavoriteManufacturerIds.has(manufacturer.id)) return undefined;
  // Saved earlier = touched longer ago, so the list keeps a stable order.
  const updatedAt = new Date(Date.now() - (2 + index * 3) * 86_400_000).toISOString();
  return {
    id: `preview-relationship-${manufacturer.id.replace(/^preview-mfg-/, '')}`,
    sellerId: '',
    manufacturerId: manufacturer.id,
    status: 'connected',
    activeProductIds: [],
    activeOrders: 0,
    totalOrders: 0,
    awaitingPayment: 0,
    threadId: null,
    manufacturer: {
      id: manufacturer.id,
      businessName: manufacturer.name,
      country: manufacturer.country,
      city: manufacturer.city,
      specialty: manufacturer.specialties.join(', '),
      yearsInBusiness: manufacturer.yearsInBusiness,
      moq: manufacturer.moq,
      timeZone: manufacturer.timeZone ?? null,
      isPublicDirectory: true,
      isVerified: manufacturer.isVerified,
      payoutReady: false,
      photo: null,
    },
    unreadCount: 0,
    createdAt: new Date(Date.now() - 120 * 86_400_000).toISOString(),
    updatedAt,
  };
}

export async function saveManufacturer(manufacturerId: string): Promise<ManufacturerRelationship> {
  if (isSellerDevPreview()) {
    previewFavoriteManufacturerIds.add(manufacturerId);
    if (isPreviewDemoMode()) {
      const relationship = previewRelationship(manufacturerId);
      if (relationship) return relationship;
    }
    throw new Error('Manufacturer relationship is unavailable in this preview.');
  }
  assertCanonicalManufacturerId(manufacturerId);
  await Promise.all([
    favoriteManufacturer(manufacturerId),
    serviceRequest('/api/manufacturers/relationships', { method: 'POST', body: JSON.stringify({ manufacturerId }) }),
  ]);
  const relationship = await getRelationship(manufacturerId);
  if (!relationship) throw new Error('Manufacturer was saved but the relationship could not be refreshed.');
  return relationship;
}

export const unsaveManufacturer = unfavoriteManufacturer;

export async function getRelationships(): Promise<ManufacturerRelationship[]> {
  if (isSellerDevPreview()) {
    if (!isPreviewDemoMode()) return [];
    return [...previewFavoriteManufacturerIds]
      .map((id, index) => previewRelationship(id, index))
      .filter((relationship): relationship is ManufacturerRelationship => !!relationship);
  }
  const rows = await serviceRequest<any[]>('/api/manufacturers/relationships');
  if (!Array.isArray(rows)) throw new Error('Manufacturer relationships returned an invalid response.');
  return rows.map((row) => {
    const status: ManufacturerRelationship['status'] =
      row.status === 'blocked' ? 'paused' : row.status === 'ended' ? 'archived' : 'connected';
    return {
      id: row.id,
      sellerId: row.sellerId ?? '',
      manufacturerId: row.manufacturerId,
      status,
      activeProductIds: [],
      unreadCount: Number(row.unreadCount ?? 0),
      activeOrders: Number(row.activeOrders ?? 0),
      totalOrders: Number(row.totalOrders ?? 0),
      awaitingPayment: Number(row.awaitingPayment ?? 0),
      threadId: row.threadId ?? null,
      manufacturer: row.manufacturer ?? undefined,
      createdAt: row.createdAt ?? '',
      updatedAt: row.updatedAt ?? '',
    };
  });
}

export async function getRelationship(manufacturerId: string): Promise<ManufacturerRelationship | undefined> {
  return (await getRelationships()).find((item) => item.manufacturerId === manufacturerId);
}

export async function getInvitations(): Promise<ManufacturerInvitation[]> {
  const rows = await serviceRequest<any[]>('/api/manufacturers/invite-tokens');
  if (!Array.isArray(rows)) throw new Error('Manufacturer invitations returned an invalid response.');
  return rows.map((row) => ({
    id: row.id,
    sellerId: row.sellerId ?? '',
    companyName: row.companyName ?? '',
    contactName: row.contactName ?? '',
    email: row.contactEmail ?? '',
    notes: row.notes ?? undefined,
    productIds: [],
    inviteLink: row.inviteUrl ?? undefined,
    status: row.status ?? 'pending',
    createdAt: row.createdAt ?? now(),
  }));
}

export async function createInvitation(data: Omit<ManufacturerInvitation, 'id' | 'sellerId' | 'status' | 'createdAt'>): Promise<ManufacturerInvitation> {
  const row = await serviceRequest<any>('/api/manufacturers/invite-tokens', {
    method: 'POST',
    body: JSON.stringify({ companyName: data.companyName, contactName: data.contactName, contactEmail: data.email, notes: data.notes }),
  });
  return {
    ...data,
    id: row.id,
    sellerId: row.sellerId ?? '',
    inviteLink: row.inviteUrl,
    status: row.status ?? 'pending',
    createdAt: row.createdAt ?? now(),
  };
}

export async function getQuoteRequests(): Promise<QuoteRequest[]> {
  const rows = await serviceRequest<any[]>('/api/seller-hub/quote-requests');
  if (!Array.isArray(rows)) throw new Error('Quote requests returned an invalid response.');
  return [...rows.map(apiRowToQuoteRequest), ...(await readDrafts())];
}

export async function getQuoteRequest(id: string): Promise<QuoteRequest | undefined> {
  if (id.startsWith('local-draft-')) return (await readDrafts()).find((item) => item.id === id);
  const row = await serviceRequest<any>(`/api/seller-hub/quote-requests/${encodeURIComponent(id)}`);
  return row?.id ? apiRowToQuoteRequest(row) : undefined;
}

export async function saveQuoteRequestDraft(data: Partial<QuoteRequest> & { manufacturerId: string; productName: string }): Promise<QuoteRequest> {
  assertCanonicalManufacturerId(data.manufacturerId);
  const drafts = await readDrafts();
  const existing = data.id ? drafts.find((item) => item.id === data.id) : undefined;
  const draft: QuoteRequest = {
    status: 'draft', quantity: 100, sampleRequired: true, materials: [], colorways: [], sizes: [],
    variantQuantities: {}, hasEmbroidery: false, hasWash: false, hasHardware: false, hasLabels: false,
    customPackaging: false, fileIds: [], currentStep: 1, isDraft: true,
    ...existing, ...data,
    id: existing?.id ?? (data.id?.startsWith('local-draft-') ? data.id : localId()),
    sellerId: '',
    manufacturerId: data.manufacturerId,
    productName: data.productName,
    createdAt: existing?.createdAt ?? now(),
    updatedAt: now(),
  };
  const next = existing ? drafts.map((item) => item.id === existing.id ? draft : item) : [...drafts, draft];
  await writeDrafts(next);
  return draft;
}

export async function submitQuoteRequest(id: string): Promise<QuoteRequest> {
  const draft = (await readDrafts()).find((item) => item.id === id);
  if (!draft) throw new Error('The local draft was not found. Reopen the request and try again.');
  const row = await serviceRequest<any>('/api/seller-hub/quote-requests', {
    method: 'POST',
    body: JSON.stringify({
      manufacturerId: draft.manufacturerId,
      type: draft.sampleRequired ? 'sample' : 'quote',
      productName: draft.productName,
      productType: draft.productionType ?? 'apparel',
      quantity: draft.quantity,
      colorways: draft.colorways.join(', '),
      details: draft.notes,
    }),
  });
  await writeDrafts((await readDrafts()).filter((item) => item.id !== id));
  return apiRowToQuoteRequest(row);
}

async function quoteRows(): Promise<any[]> {
  const rows = await serviceRequest<any[]>('/api/seller-hub/quote-requests');
  if (!Array.isArray(rows)) throw new Error('Quotes returned an invalid response.');
  return rows;
}

export async function getQuotes(): Promise<Quote[]> {
  return (await quoteRows()).map(apiRowToQuote).filter((item): item is Quote => item !== null);
}

export async function getQuote(id: string): Promise<Quote | undefined> {
  const row = await serviceRequest<any>(`/api/seller-hub/quote-requests/${encodeURIComponent(id)}`);
  return apiRowToQuote(row) ?? undefined;
}

export async function getQuotesForRequest(quoteRequestId: string): Promise<Quote[]> {
  const quote = await getQuote(quoteRequestId);
  return quote ? [quote] : [];
}

export async function acceptQuote(quoteId: string): Promise<Quote | undefined> {
  const row = await serviceRequest<any>(`/api/seller-hub/quote-requests/${encodeURIComponent(quoteId)}`, {
    method: 'PATCH', body: JSON.stringify({ status: 'accepted' }),
  });
  return apiRowToQuote(row) ?? undefined;
}

export async function declineQuote(quoteId: string): Promise<void> {
  await serviceRequest(`/api/seller-hub/quote-requests/${encodeURIComponent(quoteId)}`, {
    method: 'PATCH', body: JSON.stringify({ status: 'declined' }),
  });
}

export async function withdrawQuoteRequest(quoteId: string): Promise<void> {
  await serviceRequest(`/api/seller-hub/quote-requests/${encodeURIComponent(quoteId)}`, {
    method: 'PATCH', body: JSON.stringify({ status: 'cancelled' }),
  });
}

export async function submitCounteroffer(
  quoteId: string,
  data: Omit<Counteroffer, 'id' | 'quoteId' | 'sellerId' | 'status' | 'createdAt'>,
): Promise<Counteroffer> {
  const row = await serviceRequest<any>(`/api/seller-hub/quote-requests/${encodeURIComponent(quoteId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'counteroffer_sent', counteroffer: data }),
  });
  return { id: row.id, quoteId, sellerId: row.sellerId ?? '', status: 'pending', ...data, createdAt: row.updatedAt ?? now() };
}

export async function getCounteroffersForQuote(quoteId: string): Promise<Counteroffer[]> {
  const row = await serviceRequest<any>(`/api/seller-hub/quote-requests/${encodeURIComponent(quoteId)}`);
  if (!row.counteroffer) return [];
  return [{
    id: row.id,
    quoteId,
    sellerId: row.sellerId ?? '',
    status: row.counteroffer.status ?? 'pending',
    desiredUnitPriceCents: row.counteroffer.desiredUnitPriceCents,
    desiredMoq: row.counteroffer.desiredMoq,
    desiredProductionDays: row.counteroffer.desiredProductionDays,
    desiredPaymentTerms: row.counteroffer.desiredPaymentTerms,
    notes: row.counteroffer.notes,
    createdAt: row.counteroffer.createdAt ?? row.updatedAt ?? row.createdAt,
  }];
}

export async function getManufacturerReviews(manufacturerId: string): Promise<ManufacturerReview[]> {
  if (isSellerDevPreview()) {
    return isPreviewDemoMode() ? getPreviewManufacturer(manufacturerId)?.reviews ?? [] : [];
  }
  assertCanonicalManufacturerId(manufacturerId);
  const rows = await serviceRequest<ManufacturerReview[]>(
    `/api/manufacturers/public/${encodeURIComponent(manufacturerId)}/reviews`,
  );
  if (!Array.isArray(rows)) throw new Error('Manufacturer reviews returned an invalid response.');
  return rows;
}

export async function submitManufacturerReview(
  manufacturerId: string,
  sampleOrderId: string,
  review: Omit<ManufacturerReview, 'id' | 'sellerId' | 'sellerName' | 'createdAt'>,
): Promise<ManufacturerReview> {
  assertCanonicalManufacturerId(manufacturerId);
  return serviceRequest<ManufacturerReview>(
    `/api/manufacturers/public/${encodeURIComponent(manufacturerId)}/reviews`,
    { method: 'POST', body: JSON.stringify({ sampleOrderId, ...review }) },
  );
}

export async function uploadSampleImage(sampleOrderId: string, contentType: string, bytes: Uint8Array): Promise<{ imageUrls: string[]; revision: number }> {
  const result = await serviceRequest<{ imageUrls: string[]; revision: number }>(`/api/sample-orders/${encodeURIComponent(sampleOrderId)}/images/upload`, {
    method: 'POST', headers: { 'Content-Type': contentType }, body: bytes as unknown as BodyInit,
  });
  return { imageUrls: result.imageUrls ?? [], revision: result.revision };
}

export async function getSampleImageUrls(sampleOrderId: string): Promise<string[]> {
  const result = await serviceRequest<{ imageUrls: string[] }>(`/api/sample-orders/${encodeURIComponent(sampleOrderId)}/images`);
  return result.imageUrls ?? [];
}

/**
 * Every status from payment onward means the card was paid (mirrors the
 * server's PAID_ORDER_STATUSES in lib/manufacturerTrust). A payment under
 * reversal review must never read as settled.
 */
const PAID_SAMPLE_STATUSES = new Set([
  'payment_received', 'processing', 'cut_and_sew', 'packing', 'shipped', 'delivered',
  'review_needed', 'approved', 'rejected', 'revision_requested', 'completed', 'complete',
]);

function samplePaymentStatus(row: any): Sample['paymentStatus'] {
  if (row.paymentReviewState && row.paymentReviewState !== 'none') return 'pending';
  return PAID_SAMPLE_STATUSES.has(row.status) ? 'paid' : 'pending';
}

function mapSampleOrder(row: any, imageUris: string[] = []): Sample {
  const serverRevision = Number(row.revision);
  if (!Number.isInteger(serverRevision) || serverRevision < 1) {
    throw new Error('Sample order returned without a valid revision. Reload before making changes.');
  }
  let detail: { quoteId?: string; review?: SampleReview; revisions?: SampleRevision[] } = {};
  try { detail = JSON.parse(row.notes ?? '{}'); } catch { /* server may contain plain notes */ }
  const statusMap: Record<string, Sample['status']> = {
    payment_received: 'paid', processing: 'in_development', cut_and_sew: 'in_development', packing: 'in_development',
  };
  return {
    id: row.id, sellerId: row.sellerId ?? '', manufacturerId: row.manufacturerId ?? '',
    quoteId: detail.quoteId, productName: row.title ?? '', type: 'proto',
    status: statusMap[row.status] ?? row.status ?? 'requested',
    costCents: Number(row.priceCents ?? 0),
    paymentStatus: samplePaymentStatus(row),
    estimatedCompletionDate: row.estimatedCompletionDate ?? row.deliveredAt ?? undefined,
    shippedDate: row.shippedAt ?? undefined, deliveredDate: row.deliveredAt ?? undefined,
    imageUris, fileIds: [], revisions: detail.revisions ?? [], review: detail.review,
    notes: row.description ?? undefined, createdAt: row.createdAt ?? now(), updatedAt: row.updatedAt ?? now(),
    threadId: row.threadId ?? undefined, orderType: row.orderType ?? 'sample',
    manufacturerName: row.manufacturerName ?? undefined, manufacturerCountry: row.manufacturerCountry ?? undefined,
    manufacturerPayoutReady: row.manufacturerPayoutReady === true, manufacturerHasStripe: row.manufacturerHasStripe === true,
    quantity: Number(row.quantity ?? 1), trackingNumber: row.trackingNumber ?? undefined, trackingCarrier: row.carrier ?? undefined,
    revision: serverRevision,
  };
}

export async function getSamples(): Promise<Sample[]> {
  const rows = await serviceRequest<any[]>('/api/sample-orders');
  if (!Array.isArray(rows)) throw new Error('Sample orders returned an invalid response.');
  return rows.map((row) => mapSampleOrder(row));
}

export async function getSample(id: string): Promise<Sample | undefined> {
  const row = await serviceRequest<any>(`/api/sample-orders/${encodeURIComponent(id)}`);
  if (!row?.id) return undefined;
  return mapSampleOrder(row, await getSampleImageUrls(id));
}

export async function createSample(data: {
  manufacturerId: string; quoteId?: string; productId?: string; productName: string; type?: Sample['type']; costCents: number;
}): Promise<Sample> {
  assertCanonicalManufacturerId(data.manufacturerId);
  const row = await serviceRequest<any>('/api/sample-orders', {
    method: 'POST',
    body: JSON.stringify({
      manufacturerId: data.manufacturerId, orderType: 'sample', title: data.productName,
      clientRequestId: localId(), quantity: 1, priceCents: Math.max(1, data.costCents), notes: JSON.stringify({ quoteId: data.quoteId }),
    }),
  });
  return mapSampleOrder(row);
}

export interface SampleCheckoutSession { sessionId: string; url: string | null; paymentStatus: string }
export interface BulkWalletOption { id: string; dropId: string; availableCents: number; bulkRemainingCents: number; eligible: boolean }

export async function createSampleCheckoutSession(id: string, returnUrl: string): Promise<SampleCheckoutSession> {
  return serviceRequest(`/api/sample-orders/${encodeURIComponent(id)}/checkout-session`, {
    method: 'POST', body: JSON.stringify({ returnUrl }),
  });
}

export async function confirmSamplePayment(id: string): Promise<Sample> {
  return mapSampleOrder(await serviceRequest(`/api/sample-orders/${encodeURIComponent(id)}/pay`, {
    method: 'POST', body: JSON.stringify({}),
  }));
}

export async function getBulkWalletOptions(id: string): Promise<{ requiredCents: number; wallets: BulkWalletOption[] }> {
  return serviceRequest(`/api/sample-orders/${encodeURIComponent(id)}/payment-options`);
}

export async function payBulkOrderFromWallet(id: string, walletId: string): Promise<ProductionOrder> {
  return mapBulkOrder(await serviceRequest(`/api/sample-orders/${encodeURIComponent(id)}/pay-from-wallet`, {
    method: 'POST', body: JSON.stringify({ walletId }),
  }));
}

/**
 * The sample decision was saved, but posting the manufacturer review after it
 * failed. Carries the saved sample so a caller can show the new state; its
 * message says the decision is saved, so a plain error alert stays truthful.
 */
export class SampleReviewNotPostedError extends Error {
  readonly sample: Sample;
  readonly reviewError: unknown;
  constructor(sample: Sample, reviewError: unknown) {
    super('Your decision was saved, but the manufacturer review could not be posted.');
    this.name = 'SampleReviewNotPostedError';
    this.sample = sample;
    this.reviewError = reviewError;
  }
}

export async function submitSampleReview(
  sampleId: string,
  expectedRevision: number,
  review: Omit<SampleReview, 'id' | 'sampleId' | 'sellerId' | 'createdAt'>,
): Promise<Sample | undefined> {
  const status = review.decision === 'approved' ? 'approved' : review.decision === 'rejected' ? 'rejected' : 'revision_requested';
  const row = await serviceRequest<any>(`/api/sample-orders/${encodeURIComponent(sampleId)}/sample-detail`, {
    method: 'PATCH', body: JSON.stringify({ status, expectedRevision, review }),
  });
  try {
    await submitManufacturerReview(row.manufacturerId, sampleId, {
      rating: review.overallRating,
      qualityRating: review.qualityRating || review.overallRating,
      communicationRating: review.fitRating || review.overallRating,
      deliveryRating: review.packagingRating || review.overallRating,
      comment: review.notes,
    });
  } catch (error) {
    throw new SampleReviewNotPostedError(mapSampleOrder(row), error);
  }
  return mapSampleOrder(row);
}

export async function addSampleRevision(
  sampleId: string,
  expectedRevision: number,
  revision: Omit<SampleRevision, 'id' | 'sampleId' | 'sellerId' | 'status' | 'createdAt'>,
): Promise<Sample | undefined> {
  const row = await serviceRequest<any>(`/api/sample-orders/${encodeURIComponent(sampleId)}/sample-detail`, {
    method: 'PATCH', body: JSON.stringify({ status: 'revision_requested', expectedRevision, revision }),
  });
  return mapSampleOrder(row);
}

function mapBulkOrder(row: any): ProductionOrder {
  const serverRevision = Number(row.revision);
  if (!Number.isInteger(serverRevision) || serverRevision < 1) {
    throw new Error('Production order returned without a valid revision. Reload before making changes.');
  }
  const stageMap: Record<string, ProductionStageKey> = {
    pending_payment: 'deposit_pending', payment_received: 'deposit_paid', processing: 'materials_sourcing',
    cut_and_sew: 'sewing', packing: 'packaging', shipped: 'shipped', delivered: 'delivered',
  };
  const currentStage = stageMap[row.status] ?? 'quote_accepted';
  const currentIndex = PRODUCTION_STAGES.findIndex((stage) => stage.key === currentStage);
  // A closed (cancelled / refunded) card is neither in production nor paid —
  // it must not count as an active order or show the full price as deposited.
  const closed = row.status === 'cancelled' || row.status === 'refunded';
  const status: ProductionOrder['status'] = closed ? 'cancelled'
    : ['delivered', 'complete', 'completed'].includes(row.status) ? 'completed'
    : row.status === 'pending_payment' ? 'pending' : 'active';
  return {
    id: row.id, sellerId: row.sellerId ?? '', manufacturerId: row.manufacturerId, quoteId: '',
    productName: row.title ?? '', status,
    quantity: Number(row.quantity ?? 1), variants: {}, totalCostCents: Number(row.priceCents ?? 0),
    depositAmountCents: row.status === 'pending_payment' || closed ? 0 : Number(row.priceCents ?? 0),
    remainingBalanceCents: row.status === 'pending_payment' ? Number(row.priceCents ?? 0) : 0,
    currentStage, stages: PRODUCTION_STAGES.map((stage, index) => ({ ...stage, completedAt: index < currentIndex ? row.updatedAt : undefined })),
    updates: [], qcChecklist: [], issues: [], payments: [], fileIds: [],
    trackingNumber: row.trackingNumber ?? undefined, trackingCarrier: row.carrier ?? undefined,
    deliveredDate: row.deliveredAt ?? undefined, notes: row.description ?? undefined,
    createdAt: row.createdAt, updatedAt: row.updatedAt, revision: serverRevision, threadId: row.threadId,
    manufacturerName: row.manufacturerName, manufacturerPayoutReady: row.manufacturerPayoutReady === true,
    manufacturerHasStripe: row.manufacturerHasStripe === true, walletPaymentState: row.walletPaymentState ?? null,
  };
}

export async function getProductionOrders(): Promise<ProductionOrder[]> {
  const rows = await serviceRequest<any[]>('/api/sample-orders');
  if (!Array.isArray(rows)) throw new Error('Production orders returned an invalid response.');
  return rows.filter((row) => row.orderType === 'bulk').map(mapBulkOrder);
}

export async function getProductionOrder(id: string): Promise<ProductionOrder | undefined> {
  const row = await serviceRequest<any>(`/api/sample-orders/${encodeURIComponent(id)}`);
  return row?.id && row.orderType === 'bulk' ? mapBulkOrder(row) : undefined;
}

export async function getConversations(): Promise<ManufacturerConversation[]> {
  if (isSellerDevPreview()) return [];
  const rows = await serviceRequest<ManufacturerThread[]>('/api/manufacturers/threads');
  if (!Array.isArray(rows)) throw new Error('Manufacturer threads returned an invalid response.');
  return rows.map((row) => ({
    id: row.id, sellerId: '', manufacturerId: row.manufacturerId, manufacturerName: row.manufacturerName,
    contextLabel: row.subject, lastMessage: row.lastMessage ?? undefined, lastMessageAt: row.lastMessageAt,
    unreadCount: row.unreadCount, messages: [], createdAt: row.createdAt, updatedAt: row.lastMessageAt,
  }));
}

export async function getOrCreateConversation(manufacturerId: string, opts?: {
  productId?: string; quoteId?: string; sampleId?: string; productionId?: string; contextLabel?: string;
}): Promise<ManufacturerConversation> {
  assertCanonicalManufacturerId(manufacturerId);
  const row = await serviceRequest<any>('/api/manufacturers/threads', {
    method: 'POST', body: JSON.stringify({ manufacturerId, subject: opts?.contextLabel ?? 'General' }),
  });
  return {
    id: row.id, sellerId: row.buyerClerkId ?? '', manufacturerId: row.manufacturerId ?? manufacturerId,
    manufacturerName: row.manufacturerName ?? 'Manufacturer', contextLabel: row.subject ?? opts?.contextLabel ?? 'General',
    unreadCount: row.sellerUnreadCount ?? row.unreadCount ?? 0, messages: [], lastMessage: row.lastMessage,
    lastMessageAt: row.lastMessageAt, createdAt: row.createdAt, updatedAt: row.lastMessageAt ?? row.createdAt,
  };
}

export async function getHubStats(): Promise<{
  activeQuotes: number; quotesDueToExpire: number; samplesNeedingReview: number;
  activeProduction: number; productionIssues: number; unreadMessages: number;
}> {
  const [quotes, samples, orders, conversations] = await Promise.all([
    getQuotes(), getSamples(), getProductionOrders(), getConversations(),
  ]);
  return {
    activeQuotes: quotes.filter((quote) => !['declined', 'cancelled', 'accepted'].includes(quote.status)).length,
    quotesDueToExpire: quotes.filter((quote) => new Date(quote.validUntil).getTime() <= Date.now() + 7 * 86400000).length,
    samplesNeedingReview: samples.filter((sample) => ['review_needed', 'delivered'].includes(sample.status)).length,
    activeProduction: orders.filter((order) => order.status === 'active').length,
    productionIssues: orders.reduce((sum, order) => sum + order.issues.filter((issue) => issue.status === 'open').length, 0),
    unreadMessages: conversations.reduce((sum, conversation) => sum + conversation.unreadCount, 0),
  };
}