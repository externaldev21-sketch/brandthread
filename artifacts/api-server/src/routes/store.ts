import { formatMoney } from "../lib/formatMoney";
import dns from "dns/promises";
import { allowStoreUnlock, handleStoreUnlock, sendStorePasswordPage, storeLockedFor, storePasswordRequired, storeUnlockToken } from "../lib/storePasswordGate";
import { applyStoreSettingsEffects, effectiveStoreSettings, storeAnalyticsEnabled } from "../lib/storeSettingsEffects";
import express, { Router } from "express";
import { rateLimit } from "../middlewares/rateLimit";
import {
  db, storefronts, storefrontVersions, storefrontCustomDomains,
  products, productVariants, storePixels, users,
} from "@workspace/db";
import { eq, and, desc, isNull, inArray, sql } from "drizzle-orm";
import { z } from "@workspace/api-zod";
import { requireAuth } from "../middlewares/requireAuth";
import { bodyObject, idParams, looseRecord, validateInput } from "../lib/commerceValidation";
import { getWebOrigin } from "../lib/webOrigin";
import { isUniqueViolation } from "../lib/dbErrors";
import { buildSubdomainState, subdomainFromHandle, validateSubdomain } from "../lib/storeSubdomain";
import { changeStoreSlug, findStoreSlugOwner, resolveStoreSlug } from "../lib/storeSlugAliases";
import { hasIdentityApproval, validateApprovedSubdomain } from "../lib/publicIdentityApproval";
import crypto from "crypto";
import { ATTRIBUTION_SCRIPT, buildPixelInjection, requestOptsOutOfTracking } from "../lib/growth/pixels";
import { renderBuilderHtml, safePublicBuilderData } from "../lib/storefrontBuilderPublic";
import {
  customDomainRoutingEnabled, hashStorePassword, sanitizeStoreSettingsInput,
  toOwnerStorefront, toPublicStorefront, validateStorePassword, validateStoreSlug,
} from "../lib/storeSettingsSecurity";
import { getStoreLanguage } from "../lib/storeLanguage";

const router = Router();

// ─── HMAC-signed share-preview tokens ────────────────────────────────────────
// Tokens are self-contained (payload + signature) so they survive server
// restarts, crash-recoveries, and multi-instance deployments without any
// shared state or database table.
//
// SESSION_SECRET is REQUIRED — no fallback. Both endpoints return 503 when
// the secret is absent so the feature fails closed rather than using a known key.
const _sessionSecret = process.env.SESSION_SECRET;
const _signingKey: Buffer | null = _sessionSecret
  ? crypto.createHmac("sha256", _sessionSecret).update("store-preview-v1").digest()
  : null; // null → feature unavailable; 503 returned at each endpoint

/**
 * Create an HMAC-signed, self-contained preview token.
 * Because the payload + signature are encoded in the token itself (no server
 * state), tokens survive server restarts and multi-instance deployments.
 *
 * @param ownerId  The seller's Clerk user ID.
 * @param ttlMs    Token lifetime in milliseconds. Defaults to 24 hours.
 * @param nonce    Optional entropy for distinct tokens issued in the same millisecond.
 * @param purpose  Separates short-lived private previews from public share links.
 */
function createShareToken(
  ownerId: string,
  ttlMs = 24 * 60 * 60 * 1000,
  issuedAt = Date.now(),
  nonce?: string,
  purpose: "private" | "share" = "private",
): string {
  if (!_signingKey) throw new Error("SESSION_SECRET not configured");
  const payload = Buffer.from(JSON.stringify({
    ownerId,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
    purpose,
    ...(nonce ? { nonce } : {}),
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", _signingKey).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function hashShareToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("base64url");
}

function isCurrentShareToken(token: string, currentHash: string | null): boolean {
  if (!currentHash) return false;
  const tokenHash = Buffer.from(hashShareToken(token));
  const storedHash = Buffer.from(currentHash);
  return tokenHash.length === storedHash.length && crypto.timingSafeEqual(tokenHash, storedHash);
}

function verifyShareToken(token: string): {
  ownerId: string;
  issuedAt: number;
  expiresAt: number;
  purpose?: "private" | "share";
} | null {
  if (!_signingKey) return null; // feature unavailable — fail closed
  const lastDot = token.lastIndexOf(".");
  if (lastDot === -1) return null;
  const payload = token.slice(0, lastDot);
  const sig     = token.slice(lastDot + 1);
  // Compute expected signature and compare with constant-time equality
  const expected = crypto.createHmac("sha256", _signingKey).update(payload).digest("base64url");
  const sigBuf  = Buffer.from(sig);
  const expBuf  = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

// ─── Output-encoding helpers ──────────────────────────────────────────────────

/** Escape user-controlled text for safe insertion into HTML element content */
function escapeHtml(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escape user-controlled text for safe insertion into HTML attribute values (within double-quotes) */
function escapeAttr(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Allow only hex colors (#rgb, #rrggbb, #rrggbbaa) in CSS property values */
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
function safeCssColor(val: unknown, fallback: string): string {
  const s = String(val ?? "").trim();
  return HEX_COLOR_RE.test(s) ? s : fallback;
}

/** Allow only safe characters in font-family CSS values (no semicolons, braces, parens, slashes) */
const SAFE_FONT_RE = /^[A-Za-z0-9 ,\-_'"]+$/;
function safeFontFamily(val: unknown, fallback: string): string {
  const s = String(val ?? "").trim();
  return SAFE_FONT_RE.test(s) && s.length <= 200 ? s : fallback;
}

/** Plain JSON objects only — section / FAQ / review / link entries may be anything the editor stored. */
const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A seller-entered link is safe for an <a href> on the public store page when
 * it is http(s)/mailto or has no scheme at all. Browsers ignore whitespace and
 * control characters inside a scheme ("java\tscript:"), so those are removed
 * before looking for one.
 */
export function safeLinkHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url) return null;
  const compact = url.replace(/[\u0000-\u0020\u007f]/g, "");
  if (/^(https?:|mailto:)/i.test(compact)) return url;
  return /^[^/?#]*:/.test(compact) ? null : url;
}

/** Shallow-merge a partial JSON object into a stored JSON column value. */
function mergeJsonObject(stored: unknown, incoming: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  if (!isObj(incoming)) return incoming;
  return { ...(isObj(stored) ? stored : {}), ...incoming };
}

// Brand-new, never-customized storefronts (getOrCreateStorefront's own
// insert default, below) get this theme — black/white/silver + Inter,
// matching the app's own monochrome identity, since this is the first
// thing a genuinely fresh real seller with an empty store sees. A seller
// who customizes their own theme afterward keeps their own chosen values;
// this only ever affects the untouched default.
const THREAD_THEME_LIGHT = {
  themeId: "thread",
  primaryColor: "#000000",
  secondaryColor: "#C0C0C0",
  accentColor: "#000000",
  backgroundColor: "#FFFFFF",
  textColor: "#000000",
  fontFamily: "'Inter', system-ui, sans-serif",
  borderRadius: 0,
};

const THREAD_THEME_DARK = {
  themeId: "thread",
  primaryColor: "#F5F5F3",
  secondaryColor: "#A7A7A3",
  accentColor: "#D7D7D2",
  backgroundColor: "#0B0B0B",
  textColor: "#F5F5F3",
  fontFamily: "Cormorant Garamond, Georgia, serif",
  borderRadius: 0,
};

const THREAD_THEME_SECTIONS = [
  {
    id: "thread-hero",
    type: "hero_image",
    title: "Hero Image",
    enabled: true,
    settings: {
      heading: "The new uniform.",
      description: "Considered pieces for everyday movement.",
      buttonLabel: "Shop the collection",
      fullWidth: true,
      sectionHeight: "tall",
    },
  },
  {
    id: "thread-products",
    type: "product_grid",
    title: "Product Grid",
    enabled: true,
    settings: {
      heading: "Current collection",
      description: "The pieces in rotation.",
      columns: 2,
      quickAdd: false,
    },
  },
  {
    id: "thread-story",
    type: "brand_story",
    title: "Brand Story",
    enabled: true,
    settings: {
      heading: "Designed with intention.",
      description: "Fewer pieces, better made, and meant to be worn often.",
    },
  },
  {
    id: "thread-newsletter",
    type: "newsletter",
    title: "Newsletter",
    enabled: true,
    settings: {
      heading: "Stay close.",
      description: "New releases, studio notes, and first access.",
      buttonLabel: "Join the list",
    },
  },
];

function normalizeThreadTheme(value: unknown): Record<string, unknown> {
  const theme = value && typeof value === "object"
    ? value as Record<string, unknown>
    : {};
  if (theme.themeId !== "thread") return theme;
  const dark = String(theme.backgroundColor ?? "").toUpperCase() === "#0B0B0B";
  return dark ? THREAD_THEME_DARK : THREAD_THEME_LIGHT;
}

function formatUsdCents(cents: number): string {
  return formatMoney(Math.max(0, cents));
}

/**
 * Real, in-stock products for a seller's storefront — the same catalog rows
 * the seller manages elsewhere in the app. Used to replace the numbered
 * placeholder squares that used to stand in for a product grid.
 */
async function getStoreProducts(ownerId: string, limit = 8): Promise<Array<{
  id: string; name: string; image: string | null; priceCents: number; variantId: string; inStock: boolean;
}>> {
  type ProductRow = { id: string; name: string; images: unknown };
  type VariantRow = { id: string; productId: string; priceCents: number; stock: number };

  const rows: ProductRow[] = await db
    .select({ id: products.id, name: products.name, images: products.images })
    .from(products)
    .where(and(eq(products.ownerId, ownerId), eq(products.status, "active"), isNull(products.deletedAt)))
    .orderBy(desc(products.createdAt))
    .limit(limit);
  if (rows.length === 0) return [];
  const variantRows: VariantRow[] = await db
    .select({
      id: productVariants.id, productId: productVariants.productId,
      priceCents: productVariants.priceCents, stock: productVariants.stock,
    })
    .from(productVariants)
    .where(inArray(productVariants.productId, rows.map((r: ProductRow) => r.id)));
  return rows
    .map((p: ProductRow) => {
      const variants = variantRows.filter((v: VariantRow) => v.productId === p.id);
      if (variants.length === 0) return null;
      const inStockVariant = variants.find((v: VariantRow) => v.stock > 0) ?? variants[0];
      const images = Array.isArray(p.images) ? (p.images as string[]) : [];
      return {
        id: p.id,
        name: p.name,
        image: images.length > 0 ? images[0] : null,
        priceCents: inStockVariant.priceCents,
        variantId: inStockVariant.id,
        inStock: variants.some((v: VariantRow) => v.stock > 0),
      };
    })
    .filter((p): p is NonNullable<typeof p> => p !== null);
}

import {
  normalizeCustomDomain,
  publicStorefrontView,
  publishedStorefrontForHost,
  publishedStorefrontForSlug,
  publishedStorefrontForUsername,
} from "../lib/storefrontHosting";
import { CANONICAL_WEB_ORIGIN } from "../lib/webOrigin";

// Helper — build self-contained HTML for a storefront (shared by /preview,
// /preview/:token, and the public /site/:slug route). `isPreview` only
// changes the banner shown at the top of the page; the rendering, catalog,
// cart, and checkout wiring are identical to what a real customer sees.
export async function buildPreviewHtml(ownerId: string, opts?: { isPreview?: boolean; sf?: any; optOutTracking?: boolean }): Promise<string> {
  const isPreview = opts?.isPreview ?? true;
  const sf = opts?.sf ?? await getOrCreateStorefront(ownerId);
  const [storeProducts, storeLanguage] = await Promise.all([
    getStoreProducts(ownerId),
    // Seller's "Store language": tags the page's content language only (no translation).
    getStoreLanguage(ownerId),
  ]);
  // Growth: first-party attribution capture + (validated-ID-only) Meta/TikTok pixels.
  // Only the public site gets these, never the private preview.
  let growthHead = "";
  // Store Settings → Analytics off: no attribution script or pixels.
  if (!isPreview && storeAnalyticsEnabled(sf)) {
    let pixelIds: { metaPixelId: string | null; tiktokPixelId: string | null } | undefined;
    try {
      [pixelIds] = await db.select({ metaPixelId: storePixels.metaPixelId, tiktokPixelId: storePixels.tiktokPixelId })
        .from(storePixels).where(eq(storePixels.sellerId, ownerId)).limit(1);
    } catch { /* pixels are optional; never break the store page */ }
    growthHead = ATTRIBUTION_SCRIPT + buildPixelInjection({
      metaPixelId: pixelIds?.metaPixelId, tiktokPixelId: pixelIds?.tiktokPixelId,
      cartKey: `bt_cart_${String(sf.id ?? "")}`, optOut: opts?.optOutTracking === true,
    }).head;
  }
  const theme    = (sf.theme    as any) ?? {};
  const branding = (sf.branding as any) ?? {};
  const seo      = (sf.seo     as any) ?? {};
  // A null / non-object entry in a stored list must not 500 the public page.
  const sections: any[] = Array.isArray(sf.sections) ? sf.sections.filter(isPlainObject) : [];
  // Published Store Builder collections / pages / menus (never break the page).
  const builder = renderBuilderHtml(await safePublicBuilderData(ownerId, sf));

  // CSS values — validated to hex colors and safe font names only
  const primary   = safeCssColor(theme.primaryColor,   THREAD_THEME_LIGHT.primaryColor);
  const secondary = safeCssColor(theme.secondaryColor, THREAD_THEME_LIGHT.secondaryColor);
  const bg        = safeCssColor(theme.backgroundColor,THREAD_THEME_LIGHT.backgroundColor);
  const txt       = safeCssColor(theme.textColor,      THREAD_THEME_LIGHT.textColor);
  const font      = safeFontFamily(theme.fontFamily,   THREAD_THEME_LIGHT.fontFamily);

  // Text content — HTML-escaped before interpolation
  const title   = escapeHtml(sf.title ?? "My Store");
  const tagline = escapeHtml(branding.tagline ?? "");

  const sectionHtml = sections.map((s: any) => {
    const h = escapeHtml(s.settings?.heading ?? s.title ?? "");
    const d = escapeHtml(s.settings?.description ?? s.content ?? "");
    const t = String(s.type ?? "");
    if (t.startsWith("hero")) {
      const btnLabel = escapeHtml(s.settings?.buttonLabel ?? "Shop Now");
      const rawImage = String(s.settings?.imageUri ?? "");
      const image = /^https?:\/\//i.test(rawImage)
        ? `<img class="hero-image" src="${escapeAttr(rawImage)}" alt="">`
        : `<div class="hero-image hero-placeholder" aria-hidden="true"></div>`;
      return `<section class="hero">
        ${image}
        <div class="hero-copy">
          <p class="eyebrow">Brandthread / Collection</p>
          <h1>${h || title}</h1>
          <p>${d}</p>
          <a class="text-link" href="#">${btnLabel}<span aria-hidden="true">→</span></a>
        </div>
      </section>`;
    }
    if (t === "announcement") {
      const banner = escapeHtml(s.settings?.heading ?? s.settings?.text ?? "Free shipping on orders over $150");
      return `<div class="announcement">${banner}</div>`;
    }
    if (t === "product_grid" || t === "featured_collection" || t === "collection_grid_tags") {
      const cards = storeProducts.length > 0
        ? storeProducts.map((p) => {
            const img = p.image && /^https?:\/\//i.test(p.image)
              ? `<img src="${escapeAttr(p.image)}" alt="${escapeAttr(p.name)}">`
              : `<div class="product-image-placeholder" aria-hidden="true"></div>`;
            return `<article class="product-card">
              <div class="product-image">${img}</div>
              <div class="product-meta"><span>${escapeHtml(p.name)}</span><span>${formatUsdCents(p.priceCents)}</span></div>
              <button type="button" class="add-to-cart-btn" ${p.inStock ? "" : "disabled"}
                data-product-id="${escapeAttr(p.id)}" data-variant-id="${escapeAttr(p.variantId)}"
                data-name="${escapeAttr(p.name)}" data-price="${p.priceCents}" data-image="${escapeAttr(p.image ?? "")}">
                ${p.inStock ? "Add to cart" : "Sold out"}
              </button>
            </article>`;
          }).join("")
        : `<p class="empty-catalog">No products published yet.</p>`;
      return `<section class="collection">
        <div class="section-heading"><h2>${h || "Current collection"}</h2><p>${d}</p></div>
        <div class="product-grid">${cards}</div>
      </section>`;
    }
    if (t === "brand_story") {
      return `<section class="story"><p class="eyebrow">The label</p><h2>${h}</h2><p>${d}</p></section>`;
    }
    if (t === "newsletter") {
      const joinLabel = escapeHtml(s.settings?.buttonLabel ?? "Join");
      // On the live site the form really subscribes (POST /api/public/stores/:slug/subscribe);
      // the seller's private preview keeps the inert form so nothing is ever saved from it.
      if (!isPreview) {
        return `<section class="newsletter"><h2>${h}</h2><p>${d}</p><form class="bt-subscribe" novalidate><input type="email" name="email" aria-label="Email address" placeholder="Email address" autocomplete="email" required><input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0"><button type="submit">${joinLabel}</button></form><p class="bt-subscribe-msg" role="status" aria-live="polite"></p></section>`;
      }
      return `<section class="newsletter"><h2>${h}</h2><p>${d}</p><form><input aria-label="Email address" placeholder="Email address"><button type="button">${joinLabel}</button></form></section>`;
    }
    if (t === "faq") {
      const faqs: Array<{ q?: string; a?: string }> = Array.isArray(s.settings?.faqs) ? s.settings.faqs.filter(isPlainObject) : [];
      return `<section class="faq-section">
        <div class="section-heading"><h2>${h || "Questions"}</h2></div>
        ${faqs.map((f) => `<details class="faq-item"><summary>${escapeHtml(f.q)}</summary><p>${escapeHtml(f.a)}</p></details>`).join("")}
      </section>`;
    }
    if (t === "customer_reviews") {
      const reviews: Array<{ author?: string; text?: string; rating?: number }> = Array.isArray(s.settings?.reviews) ? s.settings.reviews.filter(isPlainObject) : [];
      return `<section class="reviews-section">
        <div class="section-heading"><h2>${h || "What people say"}</h2></div>
        <div class="reviews-grid">
          ${reviews.map((r) => `<blockquote class="review-card">
            <p>"${escapeHtml(r.text)}"</p>
            <cite>${escapeHtml(r.author)} · ${"★".repeat(Math.max(0, Math.min(5, r.rating ?? 5)))}</cite>
          </blockquote>`).join("")}
        </div>
      </section>`;
    }
    if (t === "social_links") {
      const links: Array<{ platform?: string; url?: string }> = Array.isArray(s.settings?.socialLinks) ? s.settings.socialLinks.filter(isPlainObject) : [];
      return `<section class="social-links-section">
        ${h ? `<h2>${h}</h2>` : ""}
        <div class="social-links-row">
          ${links.map((l) => ({ l, href: safeLinkHref(l.url) })).filter((x) => x.href).map(({ l, href }) => `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.platform ?? "Link")}</a>`).join("")}
        </div>
      </section>`;
    }
    if (t === "contact_form") {
      const email = escapeAttr(s.settings?.contactEmail ?? "");
      return `<section class="contact-section">
        <div class="section-heading"><h2>${h || "Get in touch"}</h2><p>${d}</p></div>
        ${email
          ? `<a class="text-link" href="mailto:${email}">Email us<span aria-hidden="true">→</span></a>`
          : `<p class="empty-catalog">Contact form is not set up yet.</p>`}
      </section>`;
    }
    if (t === "footer" || t === "spacer") {
      // The page's global <footer> already renders below; a "footer" block in
      // the section list is a builder-side placeholder and needs no markup of
      // its own here, same as a spacer.
      return "";
    }
    return `<section class="standard-section">
      <h2>${h}</h2>
      <p>${d}</p>
    </section>`;
  }).join("\n");

  // sectionHtml can be a non-empty STRING (so the old `sectionHtml ||
  // fallback` check below never triggered) while still rendering nothing
  // visible: a storefront whose sections are all "footer"/"spacer" (which
  // deliberately render "" — see above) joins into a whitespace-only
  // string that's truthy in JS even though the <body> is empty. That is
  // exactly how a real signed-in seller's own real preview read as a
  // blank/broken page with zero visible text — not the sections.length
  // === 0 case (which already had a working "story" welcome fallback
  // below), but a non-empty sections array whose rendered output happens
  // to be blank. hasVisibleSectionContent (trimmed) catches both; only
  // the second, previously-uncaught case gets this product-grid fallback
  // (the same "No products published yet." copy every configured
  // product_grid section already shows) — sections.length === 0 keeps
  // its existing "story" welcome message unchanged, since that one
  // already rendered correctly.
  const hasVisibleSectionContent = sectionHtml.trim().length > 0;
  const fallbackSectionHtml = !hasVisibleSectionContent && sections.length > 0
    ? (() => {
        const cards = storeProducts.length > 0
          ? storeProducts.map((p) => {
              const img = p.image && /^https?:\/\//i.test(p.image)
                ? `<img src="${escapeAttr(p.image)}" alt="${escapeAttr(p.name)}">`
                : `<div class="product-image-placeholder" aria-hidden="true"></div>`;
              return `<article class="product-card">
                <div class="product-image">${img}</div>
                <div class="product-meta"><span>${escapeHtml(p.name)}</span><span>${formatUsdCents(p.priceCents)}</span></div>
                <button type="button" class="add-to-cart-btn" ${p.inStock ? "" : "disabled"}
                  data-product-id="${escapeAttr(p.id)}" data-variant-id="${escapeAttr(p.variantId)}"
                  data-name="${escapeAttr(p.name)}" data-price="${p.priceCents}" data-image="${escapeAttr(p.image ?? "")}">
                  ${p.inStock ? "Add to cart" : "Sold out"}
                </button>
              </article>`;
            }).join("")
          : `<p class="empty-catalog">No products published yet.</p>`;
        return `<section class="collection">
          <div class="section-heading"><h2>Current collection</h2><p></p></div>
          <div class="product-grid">${cards}</div>
        </section>`;
      })()
    : "";

  // SEO fields go into attributes / <title> — escape accordingly
  const metaTitle = escapeHtml(seo.metaTitle ?? sf.title ?? "My Store");
  const metaDesc  = escapeAttr(seo.metaDescription ?? branding.tagline ?? "");
  const year      = new Date().getFullYear(); // safe integer
  const origin       = getWebOrigin();
  const pageUrl       = isPreview ? `${origin}/api/store/preview` : `${origin}/api/store/site/${escapeAttr(String(sf.slug ?? ""))}`;
  const checkoutUrl   = `${origin}/api/guest/checkout/session`;
  const subscribeUrl  = `${origin}/api/public/stores/${encodeURIComponent(String(sf.slug ?? ""))}/subscribe`;
  const storeIdSafe   = escapeAttr(String(sf.id ?? ""));
  const bannerText    = isPreview ? "Private Preview link · Not yet published" : "";

  return `<!DOCTYPE html>
<html lang="${escapeAttr(storeLanguage)}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${metaTitle}</title>
<meta name="description" content="${metaDesc}">
${growthHead}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Cormorant+Garamond:wght@400;500;600;700&family=Raleway:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{background:${bg};color:${txt};font-family:${font};-webkit-font-smoothing:antialiased;padding-bottom:64px;}
nav{display:flex;align-items:center;justify-content:space-between;padding:22px clamp(20px,4vw,64px);background:${bg}f2;border-bottom:1px solid ${secondary};position:sticky;top:0;z-index:10;}
.logo{font:500 clamp(1.1rem,2vw,1.5rem)/1 ${font};color:${txt};letter-spacing:.08em;}
.nav-links{display:flex;gap:clamp(14px,3vw,36px);}
.nav-links a,.text-link{color:${txt};text-decoration:none;font-size:.72rem;text-transform:uppercase;letter-spacing:.14em;}
.preview-banner{background:${txt};padding:8px 24px;text-align:center;font-size:.65rem;color:${bg};letter-spacing:.14em;text-transform:uppercase;}
.hero{position:relative;min-height:min(82vh,820px);display:flex;align-items:flex-end;overflow:hidden;background:${primary};}
.hero-image{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;filter:grayscale(1);opacity:.78;}
.hero-placeholder{background:linear-gradient(130deg,${primary},${secondary});}
.hero-copy{position:relative;z-index:1;width:min(760px,100%);padding:clamp(40px,8vw,110px) clamp(20px,7vw,96px);color:${bg};}
.eyebrow{font-size:.65rem;text-transform:uppercase;letter-spacing:.2em;margin-bottom:20px;opacity:.75;}
.hero h1{font:400 clamp(3.3rem,10vw,8.5rem)/.83 ${font};letter-spacing:-.04em;max-width:7ch;margin-bottom:26px;}
.hero-copy>p:not(.eyebrow){max-width:36rem;font-size:clamp(.9rem,1.4vw,1.1rem);line-height:1.6;margin-bottom:34px;}
.text-link{display:inline-flex;gap:14px;padding-bottom:7px;border-bottom:1px solid currentColor;color:${bg};}
.collection,.standard-section{padding:clamp(64px,10vw,140px) clamp(20px,4vw,64px);}
.section-heading{display:flex;justify-content:space-between;align-items:end;gap:24px;margin-bottom:40px;}
.section-heading h2,.story h2,.newsletter h2,.standard-section h2{font:400 clamp(2.3rem,6vw,5rem)/.95 ${font};letter-spacing:-.03em;}
.section-heading p,.standard-section p{max-width:28rem;color:${secondary};line-height:1.6;}
.product-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:clamp(1px,1vw,16px);}
.product-card{min-width:0;}
.product-image{aspect-ratio:4/5;background:${primary};color:${bg};display:flex;align-items:flex-end;padding:14px;filter:grayscale(1);}
.product-image span{font-size:.65rem;letter-spacing:.14em;}
.product-meta{display:flex;justify-content:space-between;padding:12px 0 28px;font-size:.72rem;text-transform:uppercase;letter-spacing:.1em;border-bottom:1px solid ${secondary};}
.story{padding:clamp(100px,16vw,220px) clamp(20px,12vw,180px);text-align:center;border-top:1px solid ${secondary};}
.story>p:last-child{max-width:44rem;margin:28px auto 0;color:${secondary};font-size:clamp(1rem,2vw,1.35rem);line-height:1.8;}
.newsletter{margin:0 clamp(20px,4vw,64px);padding:clamp(64px,10vw,120px) 0;border-top:1px solid ${secondary};border-bottom:1px solid ${secondary};}
.newsletter p{margin:16px 0 34px;color:${secondary};}
.newsletter form{display:flex;max-width:560px;border-bottom:1px solid ${txt};}
.newsletter input{flex:1;background:transparent;border:0;padding:14px 0;color:${txt};font:inherit;outline:0;}
.newsletter button{background:transparent;border:0;color:${txt};text-transform:uppercase;letter-spacing:.12em;font-size:.68rem;}
.newsletter .bt-subscribe-msg{margin:12px 0 0;font-size:.8rem;min-height:1.2em;}
.newsletter form{position:relative;}
.announcement{background:${txt};color:${bg};padding:10px 24px;text-align:center;font-size:.68rem;text-transform:uppercase;letter-spacing:.12em;}
.product-image img{width:100%;height:100%;object-fit:cover;filter:grayscale(1);}
.product-image-placeholder{width:100%;height:100%;background:${primary};}
.add-to-cart-btn{width:100%;margin-bottom:28px;padding:10px;background:transparent;border:1px solid ${txt};color:${txt};font-size:.68rem;text-transform:uppercase;letter-spacing:.1em;cursor:pointer;}
.add-to-cart-btn:disabled{opacity:.4;cursor:not-allowed;}
.add-to-cart-btn.added{background:${txt};color:${bg};}
.empty-catalog{color:${secondary};padding:24px 0;}
.faq-section,.reviews-section,.social-links-section,.contact-section{padding:clamp(48px,8vw,100px) clamp(20px,4vw,64px);border-top:1px solid ${secondary};}
.faq-item{padding:18px 0;border-bottom:1px solid ${secondary};}
.faq-item summary{cursor:pointer;font-weight:600;}
.faq-item p{margin-top:10px;color:${secondary};line-height:1.6;}
.reviews-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:24px;margin-top:24px;}
.review-card{border:1px solid ${secondary};padding:20px;}
.review-card cite{display:block;margin-top:12px;font-style:normal;font-size:.72rem;letter-spacing:.05em;color:${secondary};}
.social-links-row{display:flex;flex-wrap:wrap;gap:20px;margin-top:16px;}
.social-links-row a{color:${txt};text-decoration:none;text-transform:uppercase;font-size:.72rem;letter-spacing:.1em;border-bottom:1px solid currentColor;}
footer{padding:64px 24px;text-align:center;opacity:.6;font-size:.68rem;text-transform:uppercase;letter-spacing:.1em;}
.footer-links{margin-bottom:16px;}.footer-links a{color:${txt};text-decoration:none;margin:0 10px;}
.cart-bar{position:fixed;left:0;right:0;bottom:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 24px;background:${txt};color:${bg};font-size:.75rem;letter-spacing:.05em;}
.cart-bar button{background:${bg};color:${txt};border:0;padding:8px 18px;text-transform:uppercase;font-size:.68rem;letter-spacing:.1em;cursor:pointer;}
.checkout-overlay{position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;padding:20px;}
.checkout-panel{position:relative;width:min(420px,100%);max-height:90vh;overflow:auto;background:${bg};color:${txt};padding:28px;}
.checkout-close{position:absolute;top:14px;right:14px;background:transparent;border:0;font-size:1.4rem;color:${txt};cursor:pointer;}
.checkout-panel h3{font:400 1.6rem/1 ${font};margin-bottom:18px;}
.checkout-panel form{display:flex;flex-direction:column;gap:10px;}
.checkout-panel input{padding:11px;border:1px solid ${secondary};background:transparent;color:${txt};font:inherit;}
.checkout-panel button[type=submit]{margin-top:8px;padding:13px;background:${txt};color:${bg};border:0;text-transform:uppercase;letter-spacing:.1em;font-size:.75rem;cursor:pointer;}
.checkout-panel button[type=submit]:disabled{opacity:.5;cursor:not-allowed;}
.checkout-error{color:#c0392b;font-size:.8rem;margin-bottom:10px;}
@media(max-width:640px){.nav-links a:nth-child(n+3){display:none}.product-grid{gap:1px}.section-heading{display:block}.section-heading p{margin-top:14px}}
</style>
</head>
<body>
${bannerText ? `<div class="preview-banner">${bannerText}</div>` : ""}
<nav>
  <span class="logo">${title}</span>
  <div class="nav-links">${builder.navLinks ?? `<a href="#">Shop</a><a href="#">Collections</a><a href="#">About</a><a href="#">Contact</a>`}</div>
</nav>
${hasVisibleSectionContent ? sectionHtml : sections.length > 0 ? fallbackSectionHtml : `<section class="story">
  <p class="eyebrow">Thread Theme by Brandthread</p>
  <h1>${title}</h1>
  <p>${tagline || "Your storefront is ready. Publish to go live."}</p>
</section>`}
${builder.collectionsHtml}
${builder.pagesHtml}
<footer>${builder.footerLinks ? `<p class="footer-links">${builder.footerLinks}</p>` : ""}© ${year} ${title}. Powered by Brandthread.</footer>

<div id="bt-cart-bar" class="cart-bar" style="display:none">
  <span id="bt-cart-count">0 items</span>
  <span id="bt-cart-subtotal"></span>
  <button type="button" id="bt-cart-checkout-btn">Checkout</button>
</div>
<div id="bt-checkout-overlay" class="checkout-overlay" style="display:none">
  <div class="checkout-panel">
    <button type="button" id="bt-checkout-close" class="checkout-close" aria-label="Close">&times;</button>
    <h3>Checkout</h3>
    <div id="bt-checkout-error" class="checkout-error"></div>
    <form id="bt-checkout-form">
      <input name="contactEmail" type="email" placeholder="Email" required>
      <input name="contactPhone" type="tel" placeholder="Phone" required>
      <input name="name" placeholder="Full name" required>
      <input name="street" placeholder="Street address" required>
      <input name="city" placeholder="City" required>
      <input name="state" placeholder="State / province" required>
      <input name="zip" placeholder="ZIP / postal code" required>
      <input name="country" placeholder="Country code (e.g. US)" maxlength="2" value="US" required>
      <button type="submit" id="bt-checkout-submit">Pay now</button>
    </form>
  </div>
</div>
<script>
(function () {
  var CART_KEY = "bt_cart_${storeIdSafe}";
  var CHECKOUT_URL = ${JSON.stringify(checkoutUrl)};
  var PAGE_URL = ${JSON.stringify(pageUrl)};
  var SUBSCRIBE_URL = ${JSON.stringify(subscribeUrl)};

  function readCart() {
    try {
      var raw = window.localStorage.getItem(CART_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (e) { return []; }
  }
  function writeCart(items) {
    try { window.localStorage.setItem(CART_KEY, JSON.stringify(items)); } catch (e) {}
  }
  function renderCartBar() {
    var items = readCart();
    var bar = document.getElementById("bt-cart-bar");
    var count = items.reduce(function (n, it) { return n + it.quantity; }, 0);
    var subtotal = items.reduce(function (n, it) { return n + it.priceCents * it.quantity; }, 0);
    if (count === 0) { bar.style.display = "none"; return; }
    bar.style.display = "flex";
    document.getElementById("bt-cart-count").textContent = count + (count === 1 ? " item" : " items");
    document.getElementById("bt-cart-subtotal").textContent = (subtotal / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
  }
  function addToCart(btn) {
    var items = readCart();
    var productId = btn.getAttribute("data-product-id");
    var variantId = btn.getAttribute("data-variant-id");
    var existing = items.find(function (it) { return it.variantId === variantId; });
    if (existing) {
      existing.quantity += 1;
    } else {
      items.push({
        productId: productId, variantId: variantId,
        name: btn.getAttribute("data-name"),
        priceCents: parseInt(btn.getAttribute("data-price"), 10) || 0,
        quantity: 1,
      });
    }
    writeCart(items);
    renderCartBar();
    btn.classList.add("added");
    var original = btn.textContent;
    btn.textContent = "Added";
    setTimeout(function () { btn.textContent = original; btn.classList.remove("added"); }, 1200);
  }

  document.addEventListener("click", function (e) {
    var btn = e.target.closest(".add-to-cart-btn");
    if (btn && !btn.disabled) addToCart(btn);
  });

  var overlay = document.getElementById("bt-checkout-overlay");
  document.getElementById("bt-cart-checkout-btn").addEventListener("click", function () {
    overlay.style.display = "flex";
  });
  document.getElementById("bt-checkout-close").addEventListener("click", function () {
    overlay.style.display = "none";
  });

  document.getElementById("bt-checkout-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var items = readCart();
    if (items.length === 0) return;
    var form = e.target;
    var errorEl = document.getElementById("bt-checkout-error");
    var submitBtn = document.getElementById("bt-checkout-submit");
    errorEl.textContent = "";
    submitBtn.disabled = true;
    submitBtn.textContent = "Processing…";
    var idempotencyKey = "web-" + Date.now() + "-" + Math.random().toString(36).slice(2);
    var payload = {
      items: items.map(function (it) { return { productId: it.productId, variantId: it.variantId, quantity: it.quantity }; }),
      successUrl: PAGE_URL + "?checkout=success",
      cancelUrl: PAGE_URL + "?checkout=cancelled",
      contactEmail: form.contactEmail.value,
      contactPhone: form.contactPhone.value,
      shippingAddress: {
        name: form.name.value,
        street: form.street.value,
        city: form.city.value,
        state: form.state.value,
        zip: form.zip.value,
        country: form.country.value,
        phone: form.contactPhone.value,
      },
      clientIdempotencyKey: idempotencyKey,
      attribution: window.__btAttribution || undefined,
    };
    fetch(CHECKOUT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then(function (res) {
      return res.json().then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (result) {
      if (!result.ok || !result.data || !result.data.url) {
        throw new Error((result.data && result.data.error) || "Could not start checkout.");
      }
      writeCart([]);
      window.location.href = result.data.url;
    }).catch(function (err) {
      errorEl.textContent = err.message || "Could not start checkout. Please try again.";
      submitBtn.disabled = false;
      submitBtn.textContent = "Pay now";
    });
  });

  var subForm = document.querySelector("form.bt-subscribe");
  if (subForm) {
    subForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var msg = document.querySelector(".bt-subscribe-msg");
      var btn = subForm.querySelector("button");
      var email = subForm.email.value.trim();
      if (!email) { msg.textContent = "Enter your email address."; return; }
      btn.disabled = true;
      fetch(SUBSCRIBE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email, website: subForm.website.value }),
      }).then(function (res) {
        return res.json().then(function (data) { return { ok: res.ok, data: data }; });
      }).then(function (r) {
        if (!r.ok) throw new Error((r.data && r.data.error) || "Could not sign you up.");
        subForm.email.value = "";
        msg.textContent = r.data.status === "pending" ? "Check your inbox to confirm your subscription." : "You're on the list.";
      }).catch(function (err) {
        msg.textContent = err.message || "Could not sign you up. Please try again.";
      }).then(function () { btn.disabled = false; });
    });
  }

  renderCartBar();
})();
</script>
</body>
</html>`;
}

const EXPIRED_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Preview Expired</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{background:#07070f;color:#f4f4ff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px;}
.card{max-width:360px;}.icon{font-size:3rem;margin-bottom:16px;}.title{font-size:1.4rem;font-weight:700;margin-bottom:8px;}.sub{opacity:0.55;font-size:0.9rem;line-height:1.6;}</style>
</head><body><div class="card"><div class="icon">⏰</div><p class="title">Preview link expired</p><p class="sub">This preview link was only valid for 24 hours. Ask the seller to share a fresh link.</p></div></body></html>`;

// GET /api/store/preview/:token — public shareable preview (no auth required)
router.get("/preview/:token", async (req, res): Promise<void> => {
  const { token } = req.params;
  const entry = verifyShareToken(token);

  if (!entry || entry.expiresAt < Date.now()) {
    res.set("Content-Type", "text/html");
    res.status(410).send(EXPIRED_PAGE);
    return;
  }

  // Public share links must be the one current link saved for this storefront.
  // Short-lived private preview tokens are intentionally independent of that
  // state: the authenticated WebView flow issues them for a five-minute preview.
  // Tokens from before purpose tagging fail closed, because their kind cannot be
  // determined safely.
  if (entry.purpose !== "private" && entry.purpose !== "share") {
    res.set("Content-Type", "text/html");
    res.status(410).send(EXPIRED_PAGE);
    return;
  }
  if (entry.purpose === "share") {
    // Check revocation: a token is invalid if it was issued at or before the
    // revocation watermark (revokedAt >= issuedAt).  Using >= means a token
    // issued in the exact same millisecond as a revocation is also rejected.
    const [sf] = await db
      .select({
        sharePreviewRevokedAt: storefronts.sharePreviewRevokedAt,
        sharePreviewTokenHash: storefronts.sharePreviewTokenHash,
      })
      .from(storefronts)
      .where(eq(storefronts.ownerId, entry.ownerId))
      .limit(1);
    if (
      !isCurrentShareToken(token, sf?.sharePreviewTokenHash ?? null)
      || (sf?.sharePreviewRevokedAt && sf.sharePreviewRevokedAt.getTime() >= entry.issuedAt)
    ) {
      res.set("Content-Type", "text/html");
      res.status(410).send(EXPIRED_PAGE);
      return;
    }
  }

  const html = await buildPreviewHtml(entry.ownerId);
  res.set("Content-Type", "text/html");
  res.send(html);
});

const NOT_FOUND_PAGE = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>Store not found</title>
<style>*{box-sizing:border-box;margin:0;padding:0;}body{background:#07070f;color:#f4f4ff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px;}
.card{max-width:360px;}.title{font-size:1.4rem;font-weight:700;margin-bottom:8px;}.sub{opacity:0.55;font-size:0.9rem;line-height:1.6;}</style>
</head><body><div class="card"><p class="title">This store isn't available</p><p class="sub">It may be unpublished or the link is incorrect.</p></div></body></html>`;

// GET /api/store/site/:slug — the actual published storefront, publicly
// reachable with no auth: this is what a customer's browser hits, rendering
// straight from the storefront's saved sections/theme/branding with real
// products, a real cart, and checkout through the same guest-checkout
// endpoint the rest of the app uses. Registered before requireAuth below so
// it is genuinely public.
// Store Settings → "Password protected" (lib/storePasswordGate.ts): each
// public store page answers GET with the password page until the visitor has
// unlocked it, and POST { password } at the same URL unlocks it.
async function siteBySlug(req: express.Request) {
  const slug = await resolveStoreSlug(String(req.params.slug ?? "").toLowerCase());
  const [sf] = await db
    .select()
    .from(storefronts)
    .where(eq(storefronts.slug, slug))
    .limit(1);
  return sf && sf.status === "published" ? sf : null;
}
router.get("/site/:slug", async (req, res): Promise<void> => {
  const sf = await siteBySlug(req);
  if (!sf) {
    res.set("Content-Type", "text/html");
    res.status(404).send(NOT_FOUND_PAGE);
    return;
  }
  if (sf.slug !== req.params.slug) {
    const target = req.headers["x-brandthread-store-host"]
      ? `https://${sf.slug}.brandthread.app/`
      : `/api/store/site/${encodeURIComponent(sf.slug)}`;
    res.redirect(302, target); return;
  }
  if (storeLockedFor(req, sf)) { sendStorePasswordPage(res, sf); return; }
  const html = await buildPreviewHtml(sf.ownerId, {
    isPreview: false, sf, optOutTracking: requestOptsOutOfTracking(req.headers),
  });
  // The page differs for visitors who send Global Privacy Control / Do Not Track.
  res.set("Vary", "Sec-GPC, DNT");
  res.set("Content-Type", "text/html");
  res.send(html);
});
router.post("/site/:slug", rateLimit("authentication"), async (req, res): Promise<void> => {
  const sf = await siteBySlug(req);
  if (!sf) { res.status(404).type("html").send(NOT_FOUND_PAGE); return; }
  await handleStoreUnlock(req, res, sf);
});

// GET /api/store/by-username/:username — the Share Store link
// (brandthread.app/store/<username> redirects here; see mobile server/serve.js).
router.get("/by-username/:username", async (req, res): Promise<void> => {
  const sf = await publishedStorefrontForUsername(String(req.params.username ?? ""));
  res.set("Content-Type", "text/html");
  if (!sf) { res.status(404).send(NOT_FOUND_PAGE); return; }
  if (storeLockedFor(req, sf)) { sendStorePasswordPage(res, sf); return; }
  // Same Global Privacy Control / Do Not Track handling as /site/:slug.
  res.set("Vary", "Sec-GPC, DNT");
  res.send(await buildPreviewHtml(sf.ownerId, { isPreview: false, sf, optOutTracking: requestOptsOutOfTracking(req.headers) }));
});
router.post("/by-username/:username", rateLimit("authentication"), async (req, res): Promise<void> => {
  const sf = await publishedStorefrontForUsername(String(req.params.username ?? ""));
  if (!sf) { res.status(404).type("html").send(NOT_FOUND_PAGE); return; }
  await handleStoreUnlock(req, res, sf);
});

// GET /api/store/host-site — a store's own host: <slug>.brandthread.app or
// a verified custom domain (the web server redirects "/" there).
const hostSiteStorefront = (req: express.Request) =>
  publishedStorefrontForHost((req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host);
router.get("/host-site", async (req, res): Promise<void> => {
  const sf = await hostSiteStorefront(req);
  if (!sf) { res.redirect(302, CANONICAL_WEB_ORIGIN); return; }
  if (storeLockedFor(req, sf)) { sendStorePasswordPage(res, sf); return; }
  res.set("Content-Type", "text/html");
  // A protected store's page is per-visitor: never shared-cache it.
  res.set("Cache-Control", storePasswordRequired(sf) ? "private, no-store" : "public, max-age=60");
  // Same Global Privacy Control / Do Not Track handling as /site/:slug.
  res.set("Vary", "Sec-GPC, DNT");
  res.send(await buildPreviewHtml(sf.ownerId, { isPreview: false, sf, optOutTracking: requestOptsOutOfTracking(req.headers) }));
});
router.post("/host-site", rateLimit("authentication"), async (req, res): Promise<void> => {
  const sf = await hostSiteStorefront(req);
  if (!sf) { res.redirect(303, CANONICAL_WEB_ORIGIN); return; }
  await handleStoreUnlock(req, res, sf);
});

// GET /api/store/public/:slug — the published storefront as JSON for the
// app's buyer screens. Public by intent, so it must sit before requireAuth
// (a later copy of this route below it was unreachable without a session —
// anonymous buyers got 401). Only the public projection is returned; a
// password-protected store needs the unlock (cookie or x-store-unlock).
router.get("/public/:slug", async (req, res): Promise<void> => {
  const requested = String(req.params.slug ?? "").toLowerCase();
  const canonical = await resolveStoreSlug(requested);
  if (canonical !== requested) { res.redirect(302, `/api/store/public/${encodeURIComponent(canonical)}`); return; }
  const sf = await publishedStorefrontForSlug(canonical);
  if (!sf) { res.status(404).json({ error: "Store not found" }); return; }
  if (storeLockedFor(req, sf)) {
    res.status(403).json({ error: "This store is password protected.", code: "STORE_PASSWORD_REQUIRED", title: sf.title, passwordProtected: true });
    return;
  }
  res.json({ ...publicStorefrontView(sf), ...(await safePublicBuilderData(sf.ownerId, sf)) });
});
// POST /api/store/public/:slug/unlock { password } → { unlockToken } for x-store-unlock.
router.post("/public/:slug/unlock", rateLimit("authentication"), async (req, res): Promise<void> => {
  const canonical = await resolveStoreSlug(String(req.params.slug ?? "").toLowerCase());
  req.params.slug = canonical;
  const sf = await publishedStorefrontForSlug(String(req.params.slug ?? ""));
  if (!sf) { res.status(404).json({ error: "Store not found" }); return; }
  if (!(await allowStoreUnlock(req, res, sf, true))) return;
  const token = typeof req.body?.password === "string" ? await storeUnlockToken(sf, req.body.password) : null;
  if (!token) { res.status(401).json({ error: "That password isn't right.", code: "STORE_PASSWORD_INVALID" }); return; }
  res.json({ unlockToken: token });
});

// Everything below requires a signed-in seller. Public routes must stay above.
router.use(requireAuth);

// ── Request schemas ──────────────────────────────────────────────────────────
// The storefront JSON columns (theme/branding/seo/socialLinks/sections) are
// free-form documents written by the mobile editor, so they are only checked
// for type and size. Unknown keys pass through (and are ignored by PUT /).
const storeIdParams = idParams("id");
const saveStoreBody = bodyObject({
  title: z.string().max(300).nullish(),
  subtitle: z.string().max(1_000).nullish(),
  description: z.string().max(10_000).nullish(),
  theme: looseRecord.nullish(),
  branding: looseRecord.nullish(),
  sections: z.array(z.unknown()).max(500).nullish(),
  seo: looseRecord.nullish(),
  socialLinks: looseRecord.nullish(),
  analyticsCode: z.string().max(20_000).nullish(),
});
const saveVersionBody = bodyObject({
  label: z.string().max(300).optional(),
  snapshot: looseRecord.nullish(),
});
const addDomainBody = bodyObject({ domain: z.string().max(253) });

// ─── Helper — get or create storefront for a seller ──────────────────────────
export async function getOrCreateStorefront(ownerId: string) {
  const existing = await db
    .select()
    .from(storefronts)
    .where(eq(storefronts.ownerId, ownerId))
    .limit(1);

  if (existing[0]) return existing[0];

  // Auto-generate a slug from ownerId
  const slug = `store-${crypto.randomBytes(4).toString("hex")}`;
  const [created] = await db
    .insert(storefronts)
    .values({
      ownerId,
      slug,
      title: "My Store",
      theme: THREAD_THEME_LIGHT,
      sections: THREAD_THEME_SECTIONS,
      branding: { tagline: "", logoUrl: "", targetAudience: "" },
    })
    .returning();
  return created;
}

// GET /api/store — get the seller's storefront
router.get("/", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  // Keep the revocation watermark explicit in the response so clients can
  // refresh preview-link status whenever the seller returns to the screen.
  // toOwnerStorefront strips the store password hash (exposes hasStorePassword).
  res.json({
    ...toOwnerStorefront(sf),
    storeSettings: await effectiveStoreSettings(ownerId, sf),
    sharePreviewRevokedAt: sf.sharePreviewRevokedAt?.toISOString() ?? null,
    customDomainRoutingEnabled: customDomainRoutingEnabled(),
  });
});

const BUILDER_ARRAY_FIELDS = ["collections", "pages", "navigation"] as const;
const BUILDER_OBJECT_FIELDS = ["storeSettings", "brandAssets", "setupChecklist", "onboarding"] as const;
const BUILDER_MAX_JSON_BYTES = 256 * 1024;

/** Shape guard for the Store Builder JSON columns. Returns an error message or null. */
export function validateBuilderFields(body: Record<string, unknown>): string | null {
  for (const key of BUILDER_ARRAY_FIELDS) {
    if (key in body && !Array.isArray(body[key])) return `${key} must be an array`;
  }
  for (const key of BUILDER_OBJECT_FIELDS) {
    if (key in body) {
      const v = body[key];
      if (!v || typeof v !== "object" || Array.isArray(v)) return `${key} must be an object`;
    }
  }
  for (const key of [...BUILDER_ARRAY_FIELDS, ...BUILDER_OBJECT_FIELDS]) {
    if (key in body && JSON.stringify(body[key]).length > BUILDER_MAX_JSON_BYTES) {
      return `${key} is too large`;
    }
  }
  return null;
}

// PUT /api/store — save the storefront
router.put("/", validateInput({ body: saveStoreBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);

  const allowedFields = [
    "title", "subtitle", "description", "theme", "branding",
    "sections", "seo", "socialLinks", "analyticsCode",
    // Store Builder state (migration 270)
    "collections", "pages", "navigation", "storeSettings",
    "brandAssets", "setupChecklist", "onboarding",
  ];
  const builderShapeError = validateBuilderFields(req.body ?? {});
  if (builderShapeError) {
    res.status(400).json({ error: builderShapeError });
    return;
  }
  // Keys are Drizzle's camelCase column keys — `.set()` silently drops
  // snake_case keys, which is how socialLinks/analyticsCode used to vanish.
  const update: Record<string, unknown> = { updatedAt: new Date() };
  for (const key of allowedFields) {
    // An omitted (or undefined) field must leave the stored value alone.
    if (key in req.body && req.body[key] !== undefined) {
      update[key] = key === "theme"
        ? normalizeThreadTheme(req.body[key])
        : (key === "branding" || key === "seo")
          // Partial objects merge into what's stored, so a client that only
          // sends e.g. { logoUrl } doesn't wipe tagline / mission / keywords.
          ? mergeJsonObject((sf as Record<string, unknown>)[key], req.body[key])
          : key === "storeSettings" ? sanitizeStoreSettingsInput(req.body[key]) : req.body[key];
    }
  }

  // Drizzle's .set() takes the schema's camelCase keys; the snake_case
  // mapping above made it silently drop socialLinks and analyticsCode.
  for (const [snake, camel] of [["social_links", "socialLinks"], ["analytics_code", "analyticsCode"]] as const) {
    if (snake in update) {
      update[camel] = update[snake];
      delete update[snake];
    }
  }

  // Status, language, checkout and order-alert keys write through to the
  // settings that are enforced (lib/storeSettingsEffects.ts).
  if (update.storeSettings && typeof update.storeSettings === "object") {
    Object.assign(update, await applyStoreSettingsEffects(ownerId, sf, update.storeSettings as Record<string, unknown>));
  }

  const [updated] = await db
    .update(storefronts)
    .set(update as any)
    .where(eq(storefronts.id, sf.id))
    .returning();

  res.json({ ...toOwnerStorefront(updated), storeSettings: await effectiveStoreSettings(ownerId, updated) });
});

// PUT /api/store/password — set or clear the storefront access password.
// Body: { password: string | null }. Stored only as a salted scrypt hash.
router.put("/password", async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const raw = req.body?.password;
  let hash: string | null = null;
  if (raw !== null && raw !== undefined && raw !== "") {
    const err = validateStorePassword(raw);
    if (err) { res.status(400).json({ error: err }); return; }
    hash = await hashStorePassword(raw);
  }
  const sf = await getOrCreateStorefront(ownerId);
  await db
    .update(storefronts)
    .set({ storePasswordHash: hash, updatedAt: new Date() })
    .where(eq(storefronts.id, sf.id));
  res.json({ ok: true, hasStorePassword: hash !== null });
});

// PUT /api/store/slug — change the storefront's public URL slug.
// Body: { slug }. 400 invalid/reserved, 409 taken by another store.
router.put("/slug", async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  if (typeof req.body?.slug === "string" && sf.slug === req.body.slug.trim().toLowerCase()) { res.json({ slug: sf.slug }); return; }
  const result = validateStoreSlug(req.body?.slug, { brandApproved: await hasIdentityApproval(ownerId, "subdomain", String(req.body?.slug ?? "")) });
  if (!result.ok) { res.status(400).json({ error: result.error }); return; }
  if (sf.slug === result.slug) { res.json({ slug: sf.slug }); return; }
  const [taken] = await db
    .select({ id: storefronts.id })
    .from(storefronts)
    .where(eq(storefronts.slug, result.slug))
    .limit(1);
  if (taken && taken.id !== sf.id) {
    res.status(409).json({ error: "That store URL is already taken. Try another." });
    return;
  }
  try {
    const updated = await changeStoreSlug(sf.id, result.slug);
    res.json({ slug: updated.slug });
  } catch (e: any) {
    // Unique-violation race with another seller claiming the same slug.
    if (e?.code === "23505" || e?.cause?.code === "23505") {
      res.status(409).json({ error: "That store URL is already taken. Try another." });
      return;
    }
    throw e;
  }
});

// POST /api/store/publish — publish the storefront
router.post("/publish", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);

  const [updated] = await db
    .update(storefronts)
    .set({ status: "published", publishedAt: new Date(), updatedAt: new Date() })
    .where(eq(storefronts.id, sf.id))
    .returning();

  res.json(toOwnerStorefront(updated));
});

// POST /api/store/unpublish — unpublish the storefront
router.post("/unpublish", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);

  const [updated] = await db
    .update(storefronts)
    .set({ status: "draft", updatedAt: new Date() })
    .where(eq(storefronts.id, sf.id))
    .returning();

  res.json(toOwnerStorefront(updated));
});

// GET /api/store/versions — list saved versions
router.get("/versions", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);

  const versions = await db
    .select()
    .from(storefrontVersions)
    .where(eq(storefrontVersions.storefrontId, sf.id))
    .orderBy(desc(storefrontVersions.createdAt))
    .limit(20);

  res.json(versions);
});

// POST /api/store/versions — save a named version
// Body: { label?: string, snapshot?: Record<string,unknown> }
// When the client supplies a `snapshot` it is stored verbatim (preferred: the
// client captures the pre-mutation local state before the server storefront is
// updated, so the explicit payload is always more accurate than re-reading the
// server row).  When `snapshot` is absent the server falls back to the current
// DB row so callers that don't need a specific pre-mutation snapshot still work.
router.post("/versions", validateInput({ body: saveVersionBody }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { label = "Version", snapshot } = req.body;
  const sf = await getOrCreateStorefront(ownerId);

  const [version] = await db
    .insert(storefrontVersions)
    .values({
      storefrontId: sf.id,
      label,
      snapshot: (snapshot ?? toOwnerStorefront(sf)) as Record<string, unknown>,
      createdBy: ownerId,
    })
    .returning();

  res.json(version);
});

// POST /api/store/versions/:id/restore — restore a saved version
//
// Supports two snapshot schemas written by different code paths:
//
//  1. Legacy full-storefront (old implicit saves — uses current DB row as the
//     snapshot):  snap.theme present, snap.branding uses DB column shape
//     ({ tagline, logoUrl, targetAudience }).
//
//  2. Mobile compact (new explicit-payload saves): snap.themeSettings carries
//     { themeId, ... }, snap.branding carries StoreBranding
//     ({ colors, typography, ... }).
//
// Only DB columns that are actually present in the snapshot are updated;
// absent fields are left at their current values, not overwritten with null.
router.post("/versions/:id/restore", validateInput({ params: storeIdParams }), async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const sf = await getOrCreateStorefront(ownerId);

  const [version] = await db
    .select()
    .from(storefrontVersions)
    .where(and(eq(storefrontVersions.id, id), eq(storefrontVersions.storefrontId, sf.id)))
    .limit(1);

  if (!version) { res.status(404).json({ error: "Version not found" }); return; }

  const snap = version.snapshot as any;

  // Build an update object from only the fields present in this snapshot so
  // absent fields are not overwritten with undefined/null.
  const update: Record<string, unknown> = { updatedAt: new Date() };

  if ("sections"      in snap) update.sections     = snap.sections;
  if ("title"         in snap) update.title        = snap.title;
  if ("subtitle"      in snap) update.subtitle     = snap.subtitle;
  if ("description"   in snap) update.description  = snap.description;
  if ("seo"           in snap) update.seo          = snap.seo;
  if ("socialLinks"   in snap) update.socialLinks   = snap.socialLinks;
  if ("analyticsCode" in snap) update.analyticsCode = snap.analyticsCode;

  // branding: both schemas may carry it, but with different shapes.
  // Store whatever the snapshot says — the mobile client reads it back verbatim.
  if ("branding" in snap) update.branding = snap.branding;

  // theme: legacy schema has snap.theme directly (DB column shape).
  // Mobile compact schema has snap.themeSettings.themeId + snap.branding.colors.
  // Merge both into the DB theme column, preserving any existing fields not
  // captured in the snapshot.
  if ("theme" in snap) {
    update.theme = snap.theme;
  } else if (snap.themeSettings || snap.branding?.colors) {
    const existing = (sf.theme as Record<string, unknown> | null) ?? {};
    const derived: Record<string, unknown> = { ...existing };
    if (snap.themeSettings?.themeId)               derived.themeId         = snap.themeSettings.themeId;
    if (snap.branding?.colors?.primary)            derived.primaryColor    = snap.branding.colors.primary;
    if (snap.branding?.colors?.secondary)          derived.secondaryColor  = snap.branding.colors.secondary;
    if (snap.branding?.colors?.accent)             derived.accentColor     = snap.branding.colors.accent;
    if (snap.branding?.colors?.background)         derived.backgroundColor = snap.branding.colors.background;
    if (snap.branding?.colors?.text)               derived.textColor       = snap.branding.colors.text;
    if (snap.branding?.typography?.headingFont)    derived.fontFamily      = snap.branding.typography.headingFont;
    update.theme = derived;
  }

  const [restored] = await db
    .update(storefronts)
    .set(update as any)
    .where(eq(storefronts.id, sf.id))
    .returning();

  res.json(toOwnerStorefront(restored));
});

// GET /api/store/domains — list custom domains
router.get("/domains", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);

  const domains = await db
    .select()
    .from(storefrontCustomDomains)
    .where(eq(storefrontCustomDomains.storefrontId, sf.id));

  res.json(domains);
});

// POST /api/store/domains — add a custom domain
router.post("/domains", validateInput({ body: addDomainBody }), async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const domain = normalizeCustomDomain(req.body?.domain);
  if (!domain) {
    res.status(400).json({ error: "Enter a domain you own, like shop.yourbrand.com.", code: "INVALID_DOMAIN" });
    return;
  }
  const sf = await getOrCreateStorefront(ownerId);

  const verifyToken = `brandthread-verify-${crypto.randomBytes(12).toString("hex")}`;

  // One store per domain. A verified domain is never taken over; an
  // unverified claim by another store is released after 48 hours, so nobody
  // can park a brand's real domain by adding it and never verifying.
  const [held] = await db.select().from(storefrontCustomDomains)
    .where(eq(storefrontCustomDomains.domain, domain)).limit(1);
  if (held && held.storefrontId === sf.id) {
    res.json({ ...held, verificationInstructions: `Add a TXT record: _brandthread-verify.${held.domain} → ${held.verifyToken}` });
    return;
  }
  if (held && (held.verified || held.createdAt.getTime() > Date.now() - 48 * 3600_000)) {
    res.status(409).json({ error: "That domain is already connected to another store.", code: "DOMAIN_TAKEN" });
    return;
  }
  if (held) await db.delete(storefrontCustomDomains).where(eq(storefrontCustomDomains.id, held.id));

  let record;
  try {
    [record] = await db
      .insert(storefrontCustomDomains)
      .values({ storefrontId: sf.id, domain, verifyToken })
      .returning();
  } catch (err) {
    if ((err as any)?.code === "23505" || (err as any)?.cause?.code === "23505") {
      res.status(409).json({ error: "That domain is already connected to another store.", code: "DOMAIN_TAKEN" });
      return;
    }
    throw err;
  }

  res.json({ ...record, verificationInstructions: `Add a TXT record: _brandthread-verify.${domain} → ${verifyToken}` });
});

// POST /api/store/domains/:id/verify — attempt DNS verification
router.post("/domains/:id/verify", validateInput({ params: storeIdParams }), async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const sf = await getOrCreateStorefront(ownerId);

  // Verify ownership before proceeding
  const [existing] = await db
    .select()
    .from(storefrontCustomDomains)
    .where(and(eq(storefrontCustomDomains.id, id), eq(storefrontCustomDomains.storefrontId, sf.id)))
    .limit(1);

  if (!existing) { res.status(404).json({ error: "Domain not found" }); return; }

  // Real DNS TXT lookup — verify the seller has actually added the record
  let dnsVerified = false;
  try {
    const records = await dns.resolveTxt(`_brandthread-verify.${existing.domain}`);
    const flat = records.flat();
    dnsVerified = flat.includes(existing.verifyToken ?? "");
  } catch {
    // DNS not configured or lookup failed
  }

  if (!dnsVerified) {
    res.status(400).json({
      error: "DNS record not found",
      hint: `Add TXT record: _brandthread-verify.${existing.domain} → ${existing.verifyToken}`,
      note: "DNS changes can take up to 48 hours to propagate",
    }); return;
  }

  const [updated] = await db
    .update(storefrontCustomDomains)
    .set({ verified: true })
    .where(and(eq(storefrontCustomDomains.id, id), eq(storefrontCustomDomains.storefrontId, sf.id)))
    .returning();

  // DNS ownership is verified for real, but routing the domain to the store
  // and issuing SSL need a hosting integration (CUSTOM_DOMAIN_ROUTING_ENABLED).
  res.json({ ...updated, routingEnabled: customDomainRoutingEnabled() });
});

// DELETE /api/store/domains/:id — remove a custom domain
router.delete("/domains/:id", validateInput({ params: storeIdParams }), async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const { id } = req.params;
  const sf = await getOrCreateStorefront(ownerId);

  // Constrain delete to the authenticated seller's storefront
  await db
    .delete(storefrontCustomDomains)
    .where(and(eq(storefrontCustomDomains.id, id), eq(storefrontCustomDomains.storefrontId, sf.id)));

  res.json({ ok: true });
});

// GET /api/store/preview-token — generate a 5-min HMAC-signed token for the
// preview WebView. Using the same HMAC approach as share-preview means these
// tokens are self-contained: they survive server restarts and multi-instance
// deployments with zero shared state or database round-trips.
//
// The token is verified by the same verifyShareToken() function used for
// 24-hour share links — TTL enforcement is purely the expiresAt field inside
// the signed payload, so a 5-min token is simply one with a shorter TTL.
router.get("/preview-token", (req, res): void => {
  if (!_signingKey) {
    res.status(503).json({ error: "Preview unavailable: SESSION_SECRET not configured" });
    return;
  }
  const ownerId = (req as any).clerkUserId as string;
  const TTL_MS  = 5 * 60 * 1000; // 5 minutes
  const token   = createShareToken(ownerId, TTL_MS);
  res.json({ token, ttlSeconds: 300 });
});

// GET /api/store/preview — self-contained HTML for WebView preview
router.get("/preview", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const html = await buildPreviewHtml(ownerId);
  res.set("Content-Type", "text/html");
  res.send(html);
});

// POST /api/store/share-preview — generate a 24-hour shareable preview URL
router.post("/share-preview", async (req, res): Promise<void> => {
  if (!_signingKey) {
    res.status(503).json({ error: "Preview sharing unavailable: SESSION_SECRET not configured" });
    return;
  }
  const ownerId = (req as any).clerkUserId as string;

  // Read the revocation watermark so the new token is always issued strictly
  // after it. Also replace the stored fingerprint: only this latest public
  // link is valid, even if prior links have not expired yet.
  //
  // DO NOT clear sharePreviewRevokedAt: old (revoked) tokens must remain
  // rejected permanently, even after a fresh link is shared.
  // Invariant: revoke → old URL rejected → new URL accepted → old URL STILL rejected.
  const sf = await getOrCreateStorefront(ownerId);
  const revokedAtMs = sf.sharePreviewRevokedAt?.getTime() ?? 0;
  const TTL_MS = 24 * 60 * 60 * 1000;
  // Advance issuedAt past the watermark if necessary so new tokens always pass >= check.
  const issuedAt = Math.max(Date.now(), revokedAtMs + 1);
  const token = createShareToken(
    ownerId,
    TTL_MS,
    issuedAt,
    crypto.randomBytes(16).toString("base64url"),
    "share",
  );
  const expiresAt = issuedAt + TTL_MS;
  await db
    .update(storefronts)
    .set({
      sharePreviewTokenHash: hashShareToken(token),
      updatedAt: new Date(),
    })
    .where(eq(storefronts.id, sf.id));
  const origin = getWebOrigin();
  const url = `${origin}/api/store/preview/${token}`;
  res.json({ token, url, expiresAt: new Date(expiresAt).toISOString(), ttlSeconds: 86400 });
});

// DELETE /api/store/share-preview — revoke the seller's current preview link
// Clearing the stored fingerprint immediately invalidates the latest token. The
// timestamp watermark also keeps any legacy token invalid after revocation.
router.delete("/share-preview", async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  await db
    .update(storefronts)
    .set({
      sharePreviewRevokedAt: new Date(),
      sharePreviewTokenHash: null,
      updatedAt: new Date(),
    })
    .where(eq(storefronts.id, sf.id));
  res.json({ ok: true, revokedAt: new Date().toISOString() });
});

// ─── Brandthread subdomain (<slug>.brandthread.app) ──────────────────────────
// The storefront slug is the subdomain. It's platform-owned, so once claimed
// here it is 'active' — there is no client-reported verification state.

/** Case-insensitive lookup of the storefront (if any) that owns `subdomain`. */
async function findSlugOwner(subdomain: string): Promise<{ id: string } | undefined> {
  return findStoreSlugOwner(subdomain);
}

async function suggestSubdomain(ownerId: string, sf: { id: string; title?: string | null }): Promise<string | null> {
  const [user] = await db
    .select({ username: users.username, brandName: users.brandName })
    .from(users)
    .where(eq(users.clerkId, ownerId))
    .limit(1);
  const candidates = [user?.username, user?.brandName, sf.title]
    .map(subdomainFromHandle)
    .filter((c): c is string => !!c && validateSubdomain(c).ok);
  for (const candidate of [...new Set(candidates)]) {
    const owner = await findSlugOwner(candidate);
    if (!owner || owner.id === sf.id) return candidate;
  }
  return null;
}

// GET /api/store/subdomain — the seller's subdomain + state
router.get("/subdomain", async (req, res) => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  const suggestion = sf.subdomainClaimedAt ? null : await suggestSubdomain(ownerId, sf);
  res.json(buildSubdomainState(sf, suggestion));
});

// GET /api/store/subdomain/availability?name=foo
router.get("/subdomain/availability", async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  if (typeof req.query.name === "string" && sf.slug === req.query.name.trim().toLowerCase()) {
    res.json({ subdomain: sf.slug, available: true }); return;
  }
  const check = await validateApprovedSubdomain(ownerId, req.query.name);
  if (!check.ok) {
    res.json({ subdomain: String(req.query.name ?? ""), available: false, reason: check.error, message: check.message });
    return;
  }
  const owner = await findSlugOwner(check.subdomain);
  const available = !owner || owner.id === sf.id;
  res.json({
    subdomain: check.subdomain,
    available,
    ...(available ? {} : { reason: "taken", message: "That subdomain is already taken." }),
  });
});

// PUT /api/store/subdomain — claim or change the subdomain. Body: { subdomain }
router.put("/subdomain", async (req, res): Promise<void> => {
  const ownerId = (req as any).clerkUserId as string;
  const sf = await getOrCreateStorefront(ownerId);
  if (typeof req.body?.subdomain === "string" && sf.slug === req.body.subdomain.trim().toLowerCase()) {
    res.json(buildSubdomainState(sf, null)); return;
  }
  const check = await validateApprovedSubdomain(ownerId, req.body?.subdomain);
  if (!check.ok) {
    res.status(400).json({ error: check.message, reason: check.error });
    return;
  }
  const owner = await findSlugOwner(check.subdomain);
  if (owner && owner.id !== sf.id) {
    res.status(409).json({ error: "That subdomain is already taken.", reason: "taken" });
    return;
  }
  if (sf.subdomainClaimedAt && sf.slug === check.subdomain) {
    res.json(buildSubdomainState(sf, null));
    return;
  }
  try {
    const updated = await changeStoreSlug(sf.id, check.subdomain, true);
    res.json(buildSubdomainState(updated, null));
  } catch (err) {
    // Lost a race with another seller claiming the same name.
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: "That subdomain is already taken.", reason: "taken" });
      return;
    }
    throw err;
  }
});

// (GET /public/:slug is served above, before requireAuth, with the public
// projection only. A second copy here returned the raw row — password hash and
// share-preview fingerprint included — and has been removed.)

export default router;
