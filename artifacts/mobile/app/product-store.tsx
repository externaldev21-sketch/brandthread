import * as Haptics from 'expo-haptics';
/**
 * Product Store — Buyer Preview
 *
 * What buyers see when they shop a product.
 * Accessible from: product detail "Store page" tab, Thread shopping bag tap.
 */

import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet, Alert, Share, Platform, useWindowDimensions } from 'react-native';
import { CachedImage as Image } from '@/components/CachedImage';
import { LinearGradient } from 'expo-linear-gradient';
import { Icon } from '@/components/ui/Icon';
import { formatCalendarDate } from '@/lib/calendarDate';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useHeaderTopInset } from '@/hooks/useHeaderTopInset';

import { FONT, FS, SP, RADIUS, COMP, ICON } from '@/lib/theme';
import { initialsOf } from '@/lib/initials';
import { getOnAccentTextStyle, useAppTheme } from '@/contexts/AppThemeContext';
import { Header } from '@/components/layout';
import { minHitSlop } from '@/lib/hitSlop';
import { BrandthreadCard, PrimaryButton, SecondaryButton, StatusBadge, FilterChip, SectionHeader } from '@/components/BrandthreadUI';
import { getProduct } from '@/services/productService';
import { Product, ProductVariant, OptionValue } from '@/services/productTypes';
import { useApi } from '@/lib/api';
import { calcPricing } from '@/lib/productUtils';
import { integerPercent } from '@/lib/money';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { buildProductUrl } from '@/lib/shareLinks';
import { MissingItemState } from '@/components/states/MissingItemState';
import { useAuth } from '@clerk/expo';
import { useSignInGate } from '@/hooks/useSignInGate';
import { getSellerFollowState, setSellerFollowing } from '@/services/socialService';
import { hapticFollow } from '@/lib/haptics';
import { PREVIEW_PRODUCT_REVIEW_SUMMARY, previewReviewsEnabled } from '@/lib/previewReviews';
import { formatMoney } from '@/lib/format';

const GALLERY_H = 380;

// ─── Helper Components ────────────────────────────────────────────────────────

function StarRow({ rating, count, styles, theme }: { rating: number; count?: number; styles: ReturnType<typeof makeStyles>; theme: ReturnType<typeof useAppTheme>['theme'] }) {
  return (
    <View style={styles.starRow}>
      {[1, 2, 3, 4, 5].map(i => (
        <Icon
          key={i}
          name="star"
          size={ICON.xs}
          color={i <= Math.round(rating) ? theme.warning : theme.subtle}
        />
      ))}
      {count !== undefined && (
        <Text style={styles.starCount}>{rating.toFixed(1)} ({count} reviews)</Text>
      )}
    </View>
  );
}

function AccordionSection({ title, children, styles, theme }: { title: string; children: React.ReactNode; styles: ReturnType<typeof makeStyles>; theme: ReturnType<typeof useAppTheme>['theme'] }) {
  const [open, setOpen] = useState(false);
  return (
    <View style={styles.accordionWrap}>
      <TouchableOpacity
        style={styles.accordionHeader}
        onPress={() => { setOpen(v => !v); }}
        activeOpacity={0.7}
      >
        <Text style={styles.accordionTitle}>{title}</Text>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={ICON.sm} color={theme.muted} />
      </TouchableOpacity>
      {open && <View style={styles.accordionBody}>{children}</View>}
      <View style={styles.accordionDivider} />
    </View>
  );
}

function AccordionText({ text, styles }: { text: string; styles: ReturnType<typeof makeStyles> }) {
  return <Text style={styles.accordionText}>{text}</Text>;
}

// ─── Main Screen ─────────────────────────────────────────────────────────────

export default function ProductStoreScreen() {
  const { goToSignIn } = useSignInGate();
  const { theme } = useAppTheme();
  const {
    background: BG, surface: SURFACE, card: CARD, border: BORDER,
    text: FG, muted: MUTED, subtle: SUBTLE, success: SUCCESS,
    accent: ACCENT, accentLight: ACCENT_LIGHT, accentDim: ACCENT_DIM,
    secondary: CYAN, secondaryDim: CYAN_DIM, warning: ORANGE, error: RED,
    onAccent: ON_DARK,
  } = theme;
  const SUCCESS_DIM = `${SUCCESS}26`;
  const BLUE = theme.accentLight;
  const s = React.useMemo(() => makeStyles(theme), [theme]);
  // Live window width so the gallery re-fits on iPad rotation / split view.
  const { width: SCREEN_W } = useWindowDimensions();
  const router = useRouter();
  const { id, variantId } = useLocalSearchParams<{ id: string; variantId?: string }>();
  const insets = useSafeAreaInsets();
  const headerTopInset = useHeaderTopInset();

  const api = useApi();
  const [product, setProduct] = useState<Product | null>(null);
  const [loading, setLoading] = useState(true);
  const [mediaIndex, setMediaIndex] = useState(0);
  const [sellerVerified, setSellerVerified] = useState(false);

  useEffect(() => {
    (api as any).seller?.getProfile?.()
      ?.then((p: any) => setSellerVerified(!!p?.verified))
      ?.catch(() => {});
  }, []);

  // Follow the seller for real (was an alert-only placeholder): state is
  // read from the server and the toggle goes through setSellerFollowing so
  // every profile/count on screen updates from the confirmed result.
  const { isSignedIn, userId: viewerId } = useAuth();
  // This screen is also the seller's own "View store page" preview — there,
  // Follow keeps its preview explanation (you can't follow yourself).
  const isOwnStorePreview = !!product?.sellerId && product.sellerId === viewerId;
  const [followingSeller, setFollowingSeller] = useState<boolean | null>(null);
  const [followBusy, setFollowBusy] = useState(false);
  useEffect(() => {
    const sellerId = product?.sellerId;
    if (!sellerId || !isSignedIn || sellerId === viewerId) { setFollowingSeller(null); return; }
    let cancelled = false;
    getSellerFollowState(sellerId)
      .then((state) => { if (!cancelled) setFollowingSeller(!!state?.isFollowing); })
      .catch(() => { if (!cancelled) setFollowingSeller(false); });
    return () => { cancelled = true; };
  }, [product?.sellerId, isSignedIn, viewerId]);

  const handleFollowSeller = async () => {
    const sellerId = product?.sellerId;
    if (!sellerId || followBusy) return;
    if (!isSignedIn) { goToSignIn(); return; }
    const was = followingSeller === true;
    hapticFollow(!was);
    setFollowingSeller(!was);
    setFollowBusy(true);
    try {
      const state = await setSellerFollowing(sellerId, !was);
      setFollowingSeller(!!state?.isFollowing);
    } catch {
      setFollowingSeller(was);
      Alert.alert(was ? 'Could not unfollow' : 'Could not follow', 'Check your connection and try again.');
    } finally {
      setFollowBusy(false);
    }
  };
  // Real review rollup for this product; the stars row hides until it has reviews.
  const [reviewSummary, setReviewSummary] = useState<{ avgRating: number; totalCount: number } | null>(null);
  useEffect(() => {
    if (!id) return;
    if (previewReviewsEnabled()) { setReviewSummary(PREVIEW_PRODUCT_REVIEW_SUMMARY); return; }
    let cancelled = false;
    api.reviews.forProduct(id)
      .then((r) => { if (!cancelled) setReviewSummary({ avgRating: Number(r?.avgRating ?? 0), totalCount: Number(r?.totalCount ?? 0) }); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [id]);

  // Selected option values: { [optionId]: valueId }
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string>>({});

  // Accordion state handled inside AccordionSection

  // ── Load product ───────────────────────────────────────────────────────────

  useEffect(() => {
    async function load() {
      let p: Product | undefined;
      try {
        if (id) {
          p = await getProduct(id);
        }
      } catch {
        // Failed fetch falls through to the not-found state instead of an endless "Loading…".
        p = undefined;
      }
      // No demo fallback — if the product is not found, the screen shows an error.
      setProduct(p ?? null);

      if (p) {
        // Pre-select first value for each option
        const defaults: Record<string, string> = {};
        p.options.forEach(opt => {
          if (opt.values.length > 0) {
            defaults[opt.id] = opt.values[0].id;
          }
        });

        // Override with variantId if provided
        if (variantId) {
          const variant = p.variants.find(v => v.id === variantId);
          if (variant) {
            variant.optionValues.forEach(ov => {
              defaults[ov.optionId] = ov.valueId;
            });
          }
        }

        setSelectedOptions(defaults);
      }
      setLoading(false);
    }
    load();
  }, [id, variantId]);

  // ── Derived state ──────────────────────────────────────────────────────────

  const pricing = product ? calcPricing(product.pricing) : null;

  const selectedVariant = product?.variants.find(v =>
    v.optionValues.every(ov => selectedOptions[ov.optionId] === ov.valueId)
  ) ?? null;

  const effectivePrice = selectedVariant?.priceCents ?? product?.pricing.priceCents ?? 0;
  const effectiveCompare = selectedVariant?.compareAtPriceCents ?? product?.pricing.compareAtPriceCents;
  const isOnSale = effectiveCompare !== undefined && effectiveCompare > effectivePrice;
  const discountPct = isOnSale && effectiveCompare
    ? integerPercent(effectiveCompare - effectivePrice, effectiveCompare)
    : undefined;

  function getStockBadge(): { label: string; variant: 'success' | 'warning' | 'error' | 'info' | 'neutral' | 'purple' } {
    if (!product) return { label: 'Loading', variant: 'neutral' };
    const { salesModel, inventory, preorderSettings } = product;
    if (salesModel === 'pre-order' || salesModel === 'both') {
      return { label: 'Pre-order', variant: 'purple' };
    }
    if (inventory.totalStock === 0) {
      return { label: 'Sold out', variant: 'error' };
    }
    if (inventory.totalStock <= inventory.lowStockThreshold) {
      return { label: 'Low stock', variant: 'warning' };
    }
    return { label: 'In stock', variant: 'success' };
  }

  // ── Handlers ───────────────────────────────────────────────────────────────

  const handleBack = useCallback(() => {
    goBackOr(router, '/(buyer)/discover');
  }, [router]);

  const handleShare = useCallback(async () => {
    const link = buildProductUrl(product?.id);
    const message = `Check out ${product?.name ?? 'this product'} on Brandthread`;
    await Share.share(link
      ? { message: Platform.OS === 'ios' ? message : `${message} ${link}`, url: link }
      : { message });
  }, [product]);

  const handleAddToCart = useCallback(() => {
    if (product) {
      router.push(('/buyer-product-detail?productId=' + product.id + (selectedVariant ? '&variantId=' + selectedVariant.id : '')) as never);
    }
  }, [product, selectedVariant, router]);

  const handleMessageSeller = useCallback(() => {
    if (!product) return;
    const sellerName = product.vendor ?? 'Seller';
    const sellerHandle = '@' + sellerName.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const sellerInitials = sellerName
      .split(/\s+/)
      .map(w => w[0] ?? '')
      .slice(0, 2)
      .join('')
      .toUpperCase();
    router.push((
      '/buyer-conversation?participantId=' + encodeURIComponent(product.sellerId) +
      '&participantName=' + encodeURIComponent(sellerName) +
      '&participantHandle=' + encodeURIComponent(sellerHandle) +
      '&participantInitials=' + encodeURIComponent(sellerInitials) +
      '&participantColor=' + encodeURIComponent(ACCENT) +
      '&participantAccountType=seller' +
      '&type=buyer_to_seller_product' +
      '&contextProductName=' + encodeURIComponent(product.name) +
      '&contextSellerName=' + encodeURIComponent(sellerName)
    ) as never);
  }, [router, product]);

  const handleReportSeller = useCallback(() => {
    if (!product) return;
    const sellerName = product.vendor ?? 'Seller';
    router.push((
      '/buyer-report?targetType=seller&targetId=' + encodeURIComponent(product.sellerId) +
      '&targetLabel=' + encodeURIComponent(sellerName)
    ) as never);
  }, [router, product]);

  const handleBuyNow = useCallback(() => {
    if (product) {
      router.push(('/buyer-product-detail?productId=' + product.id + (selectedVariant ? '&variantId=' + selectedVariant.id : '') + '&buyNow=1') as never);
    }
  }, [product, selectedVariant, router]);

  // ── Loading state ──────────────────────────────────────────────────────────

  if (loading) {
    return (
      <View style={[s.screen, { paddingTop: headerTopInset }]}>
        <Text style={s.loadingText}>Loading…</Text>
      </View>
    );
  }

  if (!product) {
    return (
      <MissingItemState
        headerTitle="Product"
        title="Product not found"
        message="It may have been removed or is no longer available."
        icon="package"
        onAction={() => goBackOr(router, '/(buyer)/discover')}
      />
    );
  }

  const stockBadge = getStockBadge();
  // Neutral placeholder gradient shown behind the gallery when a product has
  // no photo — theme-driven so it stays monochrome across all presets.
  const gradColors = [theme.cardElevated, theme.background] as const;
  const coverMedia = product.media[0];
  const isPreorder = product.salesModel === 'pre-order' || product.salesModel === 'both';
  const preorder = product.preorderSettings;
  const fundProgress = preorder?.fundingGoalUnits
    ? Math.min(1, (preorder.unitsOrdered ?? 0) / preorder.fundingGoalUnits)
    : 0;

  // Related products are loaded from real product store's storeSettings.relatedProductIds
  const relatedProductIds: string[] = product.storeSettings?.relatedProductIds ?? [];

  const STICKY_BOTTOM_H = COMP.buttonH + SP.md + Math.max(insets.bottom, SP.md);

  return (
    <View style={s.screen}>

      {/* ── ScrollView content ──────────────────────────────────────────── */}
      <ScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: STICKY_BOTTOM_H + SP.lg }}
      >

        {/* 1. Header row */}
        <Header
          title="Product Preview"
          onBack={handleBack}
          actions={[{ icon: 'share-2', onPress: handleShare, accessibilityLabel: 'Share product' }]}
        />

        {/* Preview notice */}
        <View style={s.previewNotice}>
          <StatusBadge label="Preview" variant="purple" />
          <Text style={s.previewText}>Buyer view — this is what shoppers see</Text>
        </View>

        {/* 2. Media gallery */}
        <View style={[s.galleryWrap, { width: SCREEN_W, height: GALLERY_H }]}>
          {coverMedia ? (
            <Image
              cachePolicy="memory-disk"
              source={{ uri: coverMedia.uri }}
              style={s.galleryImage}
              contentFit="cover"
            />
          ) : (
            <LinearGradient
              colors={gradColors as unknown as readonly [string, string, ...string[]]}
              style={s.galleryGradient}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <Icon name="image" size={ICON.xxl} color={SUBTLE} />
              <Text style={s.galleryPlaceholderText}>{product.category}</Text>
            </LinearGradient>
          )}

          {/* Watermark */}
          <View style={s.watermarkWrap}>
            <Text style={s.watermark}>Seller preview</Text>
          </View>

          {/* Dots indicator */}
          {product.media.length > 1 && (
            <View style={s.dotsRow}>
              {product.media.map((_, i) => (
                <View
                  key={i}
                  style={[s.dot, i === mediaIndex && s.dotActive]}
                />
              ))}
            </View>
          )}
        </View>

        {/* 3. Seller row */}
        {(() => {
          const sellerName = product.vendor ?? 'Seller';
          const sellerInitial = sellerName[0]?.toUpperCase() ?? 'S';
          return (
            <View style={s.sellerRow}>
              <View style={s.avatarCircle}>
                <Text style={s.avatarInitial}>{sellerInitial}</Text>
              </View>
              <View style={s.sellerInfo}>
                <View style={s.sellerNameRow}>
                  <Text style={s.sellerName}>{sellerName}</Text>
                  {sellerVerified && <Icon name="check-circle" size={ICON.xs} color={BLUE} />}
                </View>
                {sellerVerified && <Text style={s.sellerSub}>Verified Brand</Text>}
              </View>
              <SecondaryButton
                label={followingSeller ? 'Following' : 'Follow'}
                onPress={() => {
                  if (isOwnStorePreview) { Alert.alert('Follow', 'Follow this seller to get drop alerts.'); return; }
                  void handleFollowSeller();
                }}
                small
                style={s.followBtn}
              />
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="Message seller" style={s.msgIconBtn} onPress={handleMessageSeller} activeOpacity={0.75}>
                <Icon name="mail" size={ICON.sm} color={ACCENT_LIGHT} />
              </TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel="More options"
                style={s.msgIconBtn}
                // Message seller is the mail icon beside this; the menu holds the rest.
                onPress={() => Alert.alert(
                  sellerName,
                  '',
                  [
                    { text: 'Report seller', style: 'destructive', onPress: handleReportSeller },
                    { text: 'Cancel', style: 'cancel' },
                  ]
                )}
                activeOpacity={0.75}
              >
                <Icon name="more-horizontal" size={ICON.sm} color={MUTED} />
              </TouchableOpacity>
            </View>
          );
        })()}

        {/* 4. Product info */}
        <View style={s.productInfo}>
          <Text style={s.productName}>{product.name}</Text>

          {/* Price row */}
          <View style={s.priceRow}>
            <Text style={s.retailPrice}>{formatMoney(effectivePrice)}</Text>
            {isOnSale && effectiveCompare && (
              <Text style={s.comparePrice}>{formatMoney(effectiveCompare)}</Text>
            )}
            {discountPct !== undefined && (
              <View style={s.discountBadge}>
                <Text style={s.discountText}>{discountPct}% OFF</Text>
              </View>
            )}
          </View>

          {/* Stock badge */}
          <View style={s.stockRow}>
            <StatusBadge label={stockBadge.label} variant={stockBadge.variant} />
          </View>

          {/* Stars */}
          {reviewSummary && reviewSummary.totalCount > 0 && (
            <StarRow rating={reviewSummary.avgRating} count={reviewSummary.totalCount} styles={s} theme={theme} />
          )}
        </View>

        {/* 5. Variant selector */}
        {product.options.length > 0 && (
          <View style={s.variantSection}>
            {product.options.map(option => (
              <View key={option.id} style={s.optionGroup}>
                <SectionHeader title={option.name} />
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.chipsRow}>
                  {option.values.map(val => (
                    <FilterChip
                      key={val.id}
                      label={val.value}
                      active={selectedOptions[option.id] === val.id}
                      onPress={() => setSelectedOptions(prev => ({ ...prev, [option.id]: val.id }))}
                    />
                  ))}
                </ScrollView>
              </View>
            ))}

            {/* Variant price/stock override */}
            {selectedVariant && selectedVariant.priceCents !== undefined && (
              <View style={s.variantOverride}>
                <Text style={s.variantOverrideLabel}>
                  {selectedVariant.title}: {formatMoney(selectedVariant.priceCents)}
                  {'  '}
                  <Text style={s.variantStock}>
                    ({selectedVariant.inventoryQuantity} in stock)
                  </Text>
                </Text>
              </View>
            )}
          </View>
        )}

        {/* 6. Pre-order info */}
        {isPreorder && preorder && (
          <View style={s.sectionPad}>
            <LinearGradient
              colors={[theme.accentDim, theme.secondaryDim]}
              style={s.preorderCard}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
            >
              <View style={s.preorderHeaderRow}>
                <StatusBadge label="Pre-order" variant="purple" />
              </View>
              {preorder.closeDate && (
                <View style={s.preorderRow}>
                  <Icon name="calendar" size={ICON.xs} color={MUTED} />
                  <Text style={s.preorderLabel}>Order closes:</Text>
                  <Text style={s.preorderValue}>
                    {new Date(preorder.closeDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
                  </Text>
                </View>
              )}
              {preorder.estimatedShippingDate && (
                <View style={s.preorderRow}>
                  <Icon name="truck" size={ICON.xs} color={MUTED} />
                  <Text style={s.preorderLabel}>Est. shipping:</Text>
                  <Text style={s.preorderValue}>
                    {formatCalendarDate(preorder.estimatedShippingDate)}
                  </Text>
                </View>
              )}
              {preorder.fundingGoalUnits !== undefined && (
                <View style={s.preorderProgress}>
                  <View style={s.progressTrack}>
                    <View style={[s.progressFill, { width: `${Math.round(fundProgress * 100)}%` }]} />
                  </View>
                  <Text style={s.progressText}>
                    {preorder.unitsOrdered ?? 0} of {preorder.fundingGoalUnits} units funded
                  </Text>
                </View>
              )}
              {preorder.disclaimer && (
                <Text style={s.preorderDisclaimer}>{preorder.disclaimer}</Text>
              )}
            </LinearGradient>
          </View>
        )}

        {/* 7. CTA buttons (in scroll). Add to bag is the sticky bar's button. */}
        <View style={s.ctaRow}>
          <SecondaryButton
            label="Buy now"
            onPress={handleBuyNow}
            style={s.ctaSecondary}
          />
        </View>

        {/* 8. Details accordions */}
        <View style={s.accordionsWrap}>
          <AccordionSection title="Description" styles={s} theme={theme}>
            {product.description.split('\n').map((line, i) => (
              <Text key={i} style={s.accordionText}>{line || ' '}</Text>
            ))}
          </AccordionSection>

          <AccordionSection title="Materials & Care" styles={s} theme={theme}>
            <AccordionText text="Refer to the product description for fabric and care instructions." styles={s} />
          </AccordionSection>

          <AccordionSection title="Shipping" styles={s} theme={theme}>
          <AccordionText text="Estimated 3–7 business days. Free shipping on orders over $120." styles={s} />
          </AccordionSection>

          <AccordionSection title="Returns" styles={s} theme={theme}>
          <AccordionText text="30-day returns on unworn, unwashed items with original tags attached." styles={s} />
          </AccordionSection>

          <AccordionSection title="Reviews" styles={s} theme={theme}>
          <Text style={s.accordionText}>
            {reviewSummary && reviewSummary.totalCount > 0
              ? `${reviewSummary.avgRating.toFixed(1)} out of 5 from ${reviewSummary.totalCount} ${reviewSummary.totalCount === 1 ? 'review' : 'reviews'}.`
              : 'No reviews yet — be the first to rate this piece.'}
          </Text>
          </AccordionSection>
        </View>

        {/* 9. Related products — shown only when seller has configured related IDs */}
        {relatedProductIds.length > 0 && (
          <View style={s.relatedSection}>
            <SectionHeader title="You may also like" />
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.relatedScroll}>
              {relatedProductIds.map(rpId => (
                <TouchableOpacity
                  key={rpId}
                  style={s.relatedCard}
                  activeOpacity={0.8}
                  onPress={() => router.push(('/product-store?id=' + rpId) as never)}
                >
                  <View style={[s.relatedThumb, { backgroundColor: SURFACE, alignItems: 'center', justifyContent: 'center' }]}>
                    <Icon name="image" size={ICON.lg} color={SUBTLE} />
                  </View>
                  <Text style={s.relatedName} numberOfLines={1}>View product</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        )}

        {/* 10. Seller profile link */}
        {product.vendor ? (
          <View style={s.sectionPad}>
            <TouchableOpacity
              style={s.sellerProfileCard}
              activeOpacity={0.8}
              onPress={() => router.push(('/seller-profile?id=' + product.sellerId) as never)}
            >
              <View style={s.sellerProfileIcon}>
                <Text style={s.sellerProfileInitial}>{initialsOf(product.vendor, 1)}</Text>
              </View>
              <View style={s.sellerProfileInfo}>
                <Text style={s.sellerProfileLabel}>Shop {product.vendor}</Text>
                <Text style={s.sellerProfileDesc}>View full collection</Text>
              </View>
              <Icon name="chevron-right" size={ICON.sm} color={MUTED} />
            </TouchableOpacity>
          </View>
        ) : null}

      </ScrollView>

      {/* ── Sticky bottom bar ─────────────────────────────────────────────── */}
      <View
        style={[
          s.stickyBar,
          { paddingBottom: Math.max(insets.bottom, SP.md) },
        ]}
        pointerEvents="box-none"
      >
        <TouchableOpacity
          activeOpacity={0.88}
          onPress={handleAddToCart}
          style={s.stickyBtn}
        >
          <LinearGradient
            colors={theme.primaryGradient}
            start={{ x: 0, y: 0 }}
            end={{ x: 1, y: 0 }}
            style={s.stickyBtnGrad}
          >
            <Icon name="shopping-bag" size={ICON.sm} color={theme.onAccent} />
            <Text style={[s.stickyBtnText, { color: theme.onAccent }, getOnAccentTextStyle(theme)]}>Add to bag</Text>
          </LinearGradient>
        </TouchableOpacity>
      </View>

    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const makeStyles = (theme: ReturnType<typeof useAppTheme>['theme']) => {
  const {
    background: BG, surface: SURFACE, card: CARD, border: BORDER,
    text: FG, muted: MUTED, subtle: SUBTLE, success: SUCCESS,
    accent: ACCENT, accentLight: ACCENT_LIGHT, accentDim: ACCENT_DIM,
    secondary: CYAN, secondaryDim: CYAN_DIM, error: RED, onAccent: ON_DARK,
  } = theme;
  const SUCCESS_DIM = `${SUCCESS}26`;
  const BLUE = theme.accentLight;
  return StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  loadingText: {
    color: MUTED,
    fontFamily: FONT.regular,
    fontSize: FS.base,
    textAlign: 'center',
    marginTop: SP.xxl,
  },

  // Header
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SP.md,
    paddingVertical: SP.sm,
    minHeight: COMP.headerH,
  },
  backBtn: {
    width: 36, height: 36, borderRadius: RADIUS.sm,
    backgroundColor: CARD, borderWidth: 1, borderColor: BORDER,
    alignItems: 'center', justifyContent: 'center',
  },
  headerLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: MUTED,
    letterSpacing: 0.2,
  },

  // Preview notice
  previewNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    paddingHorizontal: SP.md,
    paddingBottom: SP.sm,
  },
  previewText: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: MUTED,
  },

  // Gallery
  galleryWrap: {
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: SURFACE,
  },
  galleryImage: {
    width: '100%',
    height: '100%',
  },
  galleryGradient: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SP.sm,
  },
  galleryPlaceholderText: {
    fontSize: FS.md,
    fontFamily: FONT.medium,
    color: SUBTLE,
  },
  watermarkWrap: {
    position: 'absolute',
    top: SP.sm,
    right: SP.sm,
  },
  watermark: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: MUTED,
    fontStyle: 'italic',
  },
  dotsRow: {
    position: 'absolute',
    bottom: SP.sm,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'center',
    gap: SP.xs,
  },
  dot: {
    width: 6, height: 6, borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.3)',
  },
  dotActive: {
    backgroundColor: ON_DARK,
    width: 16,
  },

  // Seller row
  sellerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: SP.md,
    paddingVertical: SP.md,
    gap: SP.sm,
  },
  avatarCircle: {
    width: 36, height: 36, borderRadius: 18,
    backgroundColor: ACCENT + '33',
    alignItems: 'center', justifyContent: 'center',
  },
  avatarInitial: {
    fontSize: FS.base,
    fontFamily: FONT.bold,
    color: ACCENT_LIGHT,
  },
  sellerInfo: {
    flex: 1,
  },
  sellerNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.xs,
  },
  sellerName: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: FG,
  },
  sellerSub: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: MUTED,
  },
  followBtn: {
    minWidth: 72,
  },

  // Product info
  productInfo: {
    paddingHorizontal: SP.md,
    gap: SP.sm,
    marginBottom: SP.md,
  },
  productName: {
    fontSize: FS.xxl,
    fontFamily: FONT.bold,
    color: FG,
    letterSpacing: -0.5,
  },
  priceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.sm,
    flexWrap: 'wrap',
  },
  retailPrice: {
    fontVariant: ['tabular-nums'],
    fontSize: FS.xl,
    fontFamily: FONT.bold,
    color: FG,
  },
  comparePrice: {
    fontVariant: ['tabular-nums'],
    fontSize: FS.md,
    fontFamily: FONT.regular,
    color: MUTED,
    textDecorationLine: 'line-through',
  },
  discountBadge: {
    backgroundColor: RED + '22',
    borderRadius: RADIUS.pill,
    paddingHorizontal: SP.sm,
    paddingVertical: 3,
  },
  discountText: {
    fontVariant: ['tabular-nums'],
    fontSize: FS.xs,
    fontFamily: FONT.bold,
    color: RED,
  },
  stockRow: {
    flexDirection: 'row',
  },
  starRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  starCount: {
    fontVariant: ['tabular-nums'],
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: MUTED,
    marginLeft: SP.xs,
  },

  // Variants
  variantSection: {
    marginBottom: SP.md,
  },
  optionGroup: {
    marginBottom: SP.sm,
  },
  chipsRow: {
    flexDirection: 'row',
    gap: SP.sm,
    paddingHorizontal: SP.md,
    paddingBottom: SP.xs,
  },
  variantOverride: {
    paddingHorizontal: SP.md,
    marginTop: SP.xs,
  },
  variantOverrideLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: CYAN,
  },
  variantStock: {
    color: MUTED,
    fontFamily: FONT.regular,
  },

  // Pre-order
  sectionPad: {
    paddingHorizontal: SP.md,
    marginBottom: SP.md,
  },
  preorderCard: {
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: ACCENT + '40',
    padding: SP.md,
    gap: SP.sm,
  },
  preorderHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  preorderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.xs,
  },
  preorderLabel: {
    fontSize: FS.sm,
    fontFamily: FONT.medium,
    color: MUTED,
  },
  preorderValue: {
    fontSize: FS.sm,
    fontFamily: FONT.semibold,
    color: FG,
  },
  preorderProgress: {
    gap: SP.xs,
  },
  progressTrack: {
    height: 4,
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: RADIUS.pill,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: RADIUS.pill,
    backgroundColor: ACCENT,
  },
  progressText: {
    fontSize: FS.xs,
    fontFamily: FONT.medium,
    color: MUTED,
  },
  preorderDisclaimer: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: SUBTLE,
    lineHeight: 17,
  },

  // CTA buttons
  ctaRow: {
    paddingHorizontal: SP.md,
    flexDirection: 'column',
    gap: SP.sm,
    marginBottom: SP.md,
  },
  ctaSecondary: {
    width: '100%',
    height: COMP.buttonH,
  },

  // Accordions
  accordionsWrap: {
    marginBottom: SP.md,
  },
  accordionWrap: {},
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SP.md,
    paddingVertical: SP.md,
  },
  accordionTitle: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: FG,
  },
  accordionBody: {
    paddingHorizontal: SP.md,
    paddingBottom: SP.md,
    gap: SP.xs,
  },
  accordionText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: MUTED,
    lineHeight: 20,
  },
  accordionDivider: {
    height: 1,
    backgroundColor: BORDER,
    marginHorizontal: SP.md,
  },

  // Reviews
  reviewsList: {
    gap: SP.md,
    marginTop: SP.sm,
  },
  reviewCard: {
    backgroundColor: SURFACE,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: BORDER,
    padding: SP.md,
    gap: SP.xs,
  },
  reviewHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  reviewerName: {
    fontSize: FS.xs,
    fontFamily: FONT.medium,
    color: MUTED,
  },
  reviewText: {
    fontSize: FS.sm,
    fontFamily: FONT.regular,
    color: FG,
    lineHeight: 20,
  },

  // Related
  relatedSection: {
    marginBottom: SP.md,
  },
  relatedScroll: {
    paddingHorizontal: SP.md,
    gap: SP.sm,
  },
  relatedCard: {
    width: 120,
    gap: SP.xs,
  },
  relatedThumb: {
    width: 120,
    height: 120,
    borderRadius: RADIUS.md,
    backgroundColor: SURFACE,
  },
  relatedName: {
    fontSize: FS.xs,
    fontFamily: FONT.medium,
    color: FG,
  },
  relatedPrice: {
    fontVariant: ['tabular-nums'],
    fontSize: FS.xs,
    fontFamily: FONT.semibold,
    color: MUTED,
  },

  // Message icon button
  msgIconBtn: {
    width: 34, height: 34, borderRadius: RADIUS.sm,
    backgroundColor: CARD, borderWidth: 1, borderColor: BORDER,
    alignItems: 'center', justifyContent: 'center',
  },

  // Seller profile link
  sellerProfileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SP.md,
    backgroundColor: CARD,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: BORDER,
    padding: SP.md,
  },
  sellerProfileInitial: { color: ACCENT_LIGHT, fontFamily: FONT.semibold, fontSize: FS.md },
  sellerProfileIcon: {
    width: 40, height: 40, borderRadius: RADIUS.sm,
    backgroundColor: ACCENT + '18',
    alignItems: 'center', justifyContent: 'center',
  },
  sellerProfileInfo: {
    flex: 1,
  },
  sellerProfileLabel: {
    fontSize: FS.base,
    fontFamily: FONT.semibold,
    color: FG,
  },
  sellerProfileDesc: {
    fontSize: FS.xs,
    fontFamily: FONT.regular,
    color: MUTED,
  },

  // Sticky bottom bar
  stickyBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    paddingHorizontal: SP.md,
    paddingTop: SP.sm,
    backgroundColor: BG + 'F0',
    borderTopWidth: 1,
    borderTopColor: BORDER,
  },
  stickyBtn: {
    borderRadius: RADIUS.md,
    overflow: 'hidden',
  },
  stickyBtnGrad: {
    height: COMP.buttonH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: SP.sm,
  },
  stickyBtnText: {
    fontSize: FS.base,
    fontFamily: FONT.bold,
    letterSpacing: 0.2,
  },
  });
};
