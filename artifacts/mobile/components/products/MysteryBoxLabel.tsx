/**
 * One-line "Mystery box · 1 piece from N" under a product title.
 *
 * Self-contained: fetches GET /api/mystery-boxes/public/:id (works signed
 * out) and renders nothing for a normal product. N counts only pool items
 * still in stock. Odds are always disclosed to buyers.
 * Preview: `&demo=1&mystery=1` on a preview product shows a demo label.
 */
import React, { useEffect, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useColors } from '@/hooks/useColors';
import { API_BASE_URL, type MysteryBoxSummary } from '@/lib/api';
import { getDevWebPreviewRole, isPreviewDemoMode } from '@/lib/devPreview';
import { isPreviewProductId } from '@/lib/previewProducts';
import { FONT, FS, SP } from '@/lib/theme';
import { formatMoney } from '@/lib/format';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mysteryLabelText(summary: MysteryBoxSummary | null): string | null {
  if (!summary?.isMysteryBox || !summary.itemCount) return null;
  return `Mystery box · 1 piece from ${summary.itemCount}`;
}

export function MysteryBoxLabel({ productId }: { productId?: string | null }) {
  const colors = useColors();
  const params = useLocalSearchParams<{ demo?: string; mystery?: string; bt_preview?: string }>();
  // Read the rendered route, not a potentially different outer web URL.
  // This remains explicit-demo-only and is disabled on production hosts.
  const previewMystery = Platform.OS === 'web' && params.demo === '1' && params.mystery === '1'
    && isPreviewDemoMode(`?${new URLSearchParams({
      demo: params.demo, bt_preview: params.bt_preview ?? getDevWebPreviewRole() ?? 'guest',
    })}`);
  const [summary, setSummary] = useState<MysteryBoxSummary | null>(null);

  useEffect(() => {
    setSummary(null);
    if (!productId) return;
    if (isPreviewProductId(productId)) {
      if (previewMystery) {
        setSummary({
          isMysteryBox: true, itemCount: 3, reveal: 'at_purchase', priceRange: { minCents: 4000, maxCents: 9000 },
          odds: [
            { name: 'Logo Tee', variantLabel: 'M', chanceBps: 5000 },
            { name: 'Studio Hoodie', variantLabel: 'M', chanceBps: 3000 },
            { name: 'Everyday Cap', variantLabel: null, chanceBps: 2000 },
          ],
        });
      }
      return;
    }
    if (!UUID_RE.test(productId)) return;
    let cancelled = false;
    fetch(`${API_BASE_URL}/api/mystery-boxes/public/${encodeURIComponent(productId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (!cancelled && data) setSummary(data as MysteryBoxSummary); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [productId, previewMystery]);

  const text = mysteryLabelText(summary);
  if (!text) return null;
  return (
    <View style={styles.wrap} accessible accessibilityLabel={text}>
      <Text style={[styles.text, { color: colors.foreground }]}>{text}</Text>
      {summary?.priceRange ? (
        <Text style={[styles.odds, { color: colors.mutedForeground }]}>
          {`Possible item value: ${formatMoney(summary.priceRange.minCents)}–${formatMoney(summary.priceRange.maxCents)}`}
        </Text>
      ) : null}
      {summary?.odds?.length ? (
        <Text style={[styles.odds, { color: colors.mutedForeground }]}>
          {summary.odds.map((o) => `${o.name}${o.variantLabel ? ` (${o.variantLabel})` : ''} ${(o.chanceBps / 100).toFixed(o.chanceBps % 100 ? 1 : 0)}%`).join(' · ')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginBottom: SP.sm },
  text: { fontFamily: FONT.semibold, fontSize: FS.sm },
  odds: { fontFamily: FONT.regular, fontSize: FS.meta, marginTop: 2 },
});
