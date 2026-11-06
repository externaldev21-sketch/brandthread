/**
 * Gift cards in the buyer's wallet: what they own and can spend (each at its
 * own store), the ones they bought for someone else, and a field to add a
 * code (or just check its balance first). Reached from Menu, Gift cards.
 * Balances come only from the server.
 */
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { BrandthreadScreen, PressableScale } from '@/components/BrandthreadUI';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/ui';
import { RetryRow } from '@/components/ui/RetryRow';
import { CheckoutField, GUTTER, useCheckoutColors, type CheckoutColors } from '@/components/checkout/CheckoutPrimitives';
import { GiftCardFace } from '@/components/giftCards/GiftCardFace';
import { useApi } from '@/lib/api';
import { ApiError } from '@/lib/networkNotice';
import { formatCents } from '@/lib/money';
import { formatMoney, fmtRelativeDay } from '@/lib/format';
import { FONT, FS, SP } from '@/lib/theme';
import { goBackOr } from '@/lib/navigation/goBackOr';
import { isBuyerDevPreview, isPreviewDemoMode } from '@/lib/devPreview';
import { PREVIEW_CARDS } from '@/lib/giftCardsPreview';
import { giftCardBalanceCheckSummary, giftCardMask, giftCardStatusLabel, type GiftCard, type GiftCardHistoryEntry } from '@/lib/giftCards';

const HISTORY_LABEL: Record<GiftCardHistoryEntry['type'], string> = {
  issue: 'Added', redeem: 'Held at checkout', settle: 'Used on an order', release: 'Returned, checkout not completed',
  refund: 'Returned from a refund', adjust: 'Adjustment', void: 'Voided by the store',
};

export default function BuyerGiftCardsScreen() {
  const router = useRouter();
  const api = useApi();
  const ck = useCheckoutColors();
  const s = useMemo(() => makeStyles(ck), [ck]);
  const preview = isBuyerDevPreview();
  const [cards, setCards] = useState<GiftCard[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [code, setCode] = useState('');
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  // Item 119: check a code's balance without adding it (POST /api/gift-cards/lookup).
  const [checking, setChecking] = useState(false);
  const [balanceResult, setBalanceResult] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  // History per card id, so a quick toggle between cards can never show one
  // card's history under another; each has its own loading/error state.
  type HistoryState = { status: 'loading' | 'ready' | 'error'; entries: GiftCardHistoryEntry[] };
  const [historyById, setHistoryById] = useState<Record<string, HistoryState>>({});
  const historySeq = useRef<Record<string, number>>({});

  const load = useCallback(async () => {
    setFailed(false);
    if (preview) {
      // No backend in the web preview; samples only with &demo=1.
      setCards(isPreviewDemoMode() ? PREVIEW_CARDS : []);
      setLoading(false);
      return;
    }
    try {
      const result = await api.giftCards.mine();
      setCards(result.cards);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [api, preview]);
  useFocusEffect(useCallback(() => { void load(); }, [load]));

  async function add() {
    const trimmed = code.trim();
    if (!trimmed || adding || preview) return;
    setAdding(true);
    setAddError(null);
    try {
      await api.giftCards.claim(trimmed);
      setCode('');
      await load();
    } catch (err) {
      setAddError(err instanceof ApiError && err.status < 500 ? err.message.replace(/^API \d+: /, '') : 'We couldn’t check that code. Check your connection and try again.');
    } finally {
      setAdding(false);
    }
  }

  async function checkBalance() {
    const trimmed = code.trim();
    if (!trimmed || checking || preview) return;
    setChecking(true);
    setAddError(null);
    setBalanceResult(null);
    try {
      const result = await api.giftCards.lookup(trimmed);
      setBalanceResult(giftCardBalanceCheckSummary(result.card, result.storeName));
    } catch (err) {
      setAddError(err instanceof ApiError && err.status < 500 ? err.message.replace(/^API \d+: /, '') : 'We couldn’t check that balance. Check your connection and try again.');
    } finally {
      setChecking(false);
    }
  }

  const loadHistory = useCallback(async (cardId: string) => {
    if (preview) {
      setHistoryById(prev => ({ ...prev, [cardId]: { status: 'ready', entries: [] } }));
      return;
    }
    const seq = (historySeq.current[cardId] ?? 0) + 1;
    historySeq.current[cardId] = seq;
    setHistoryById(prev => ({ ...prev, [cardId]: { status: 'loading', entries: prev[cardId]?.entries ?? [] } }));
    try {
      const result = await api.giftCards.get(cardId);
      if (historySeq.current[cardId] !== seq) return;
      setHistoryById(prev => ({ ...prev, [cardId]: { status: 'ready', entries: result.history } }));
    } catch {
      if (historySeq.current[cardId] !== seq) return;
      setHistoryById(prev => ({ ...prev, [cardId]: { status: 'error', entries: [] } }));
    }
  }, [api, preview]);

  function toggle(card: GiftCard) {
    if (openId === card.id) { setOpenId(null); return; }
    setOpenId(card.id);
    void loadHistory(card.id);
  }

  const owned = cards.filter(card => card.role === 'owner');
  const sent = cards.filter(card => card.role === 'purchaser');
  const total = owned.filter(card => card.status === 'active').reduce((sum, card) => sum + card.balanceCents, 0);

  const renderCard = (card: GiftCard) => (
    <View key={card.id} style={s.cardWrap}>
      <PressableScale onPress={() => toggle(card)} accessibilityRole="button" accessibilityLabel={`${card.storeName ?? 'Store'} gift card ${giftCardMask(card)}`}>
        <GiftCardFace
          compact
          storeName={card.storeName ?? 'Gift card'}
          amountText={formatMoney(card.role === 'owner' ? card.balanceCents : card.initialCents)}
          caption={`${card.promotional ? 'Promotional · ' : ''}${giftCardMask(card)} · ${card.role === 'owner' ? giftCardStatusLabel(card) : `Sent to ${card.recipientName || card.recipientEmail || 'a friend'}`}`}
        />
      </PressableScale>
      {openId === card.id ? (
        <View style={s.history}>
          {card.role === 'owner' ? <Text style={s.fine}>Works only at {card.storeName}. {formatMoney(card.initialCents)} to start.</Text> : null}
          {historyById[card.id]?.status === 'loading' && !(historyById[card.id]?.entries.length) ? (
            <ActivityIndicator style={{ alignSelf: 'flex-start' }} testID="gift-card-history-loading" />
          ) : historyById[card.id]?.status === 'error' ? (
            <RetryRow label="Couldn’t load this card’s history" onRetry={() => void loadHistory(card.id)} testID="gift-card-history-retry" />
          ) : null}
          {(historyById[card.id]?.status === 'error' ? [] : historyById[card.id]?.entries ?? []).map(entry => (
            <View key={entry.id} style={s.historyRow}>
              <View style={{ flex: 1 }}>
                <Text style={s.historyLabel}>{HISTORY_LABEL[entry.type]}</Text>
                <Text style={s.fine}>{fmtRelativeDay(entry.createdAt)}</Text>
              </View>
              <Text style={s.historyAmount}>{entry.amountCents === 0 ? '' : `${entry.amountCents > 0 ? '+' : '−'}${formatCents(Math.abs(entry.amountCents))}`}</Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );

  return (
    <BrandthreadScreen scrollable noSafeTop>
      <ScreenHeader title="Gift cards" onBack={() => goBackOr(router)} />
      <View style={{ paddingHorizontal: GUTTER, paddingTop: SP.md }}>
        <View style={s.addRow}>
          <CheckoutField
            label="Add a gift card"
            value={code}
            onChangeText={next => { setCode(next.toUpperCase()); if (addError) setAddError(null); if (balanceResult) setBalanceResult(null); }}
            error={addError ?? undefined}
            showError
            placeholder="Enter code"
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="done"
            onSubmitEditing={() => void add()}
            style={{ flex: 1, marginBottom: 0 }}
            testID="gift-cards-code"
          />
          <Button label="Add" variant="secondary" size="small" loading={adding} disabled={!code.trim() || preview || checking} onPress={() => void add()} style={s.add} />
        </View>
        <View style={s.checkRow}>
          <Button
            label="Check balance"
            variant="tertiary"
            size="small"
            icon="search"
            loading={checking}
            disabled={!code.trim() || preview || adding}
            onPress={() => void checkBalance()}
            testID="gift-cards-check-balance"
          />
          {balanceResult ? (
            <Text style={s.balanceResult} accessibilityLiveRegion="polite" testID="gift-cards-balance-result">{balanceResult}</Text>
          ) : null}
        </View>

        {loading ? (
          <View style={s.center}><ActivityIndicator /></View>
        ) : failed ? (
          <RetryRow label="Couldn’t load your gift cards" onRetry={() => void load()} />
        ) : cards.length === 0 ? (
          <View style={s.center}>
            <Text style={s.emptyTitle}>No gift cards yet</Text>
            <Text style={s.fine}>Add a code above, or buy one from a store’s profile menu.</Text>
          </View>
        ) : (
          <>
            {owned.length > 0 ? (
              <>
                <Text style={s.label}>Your cards</Text>
                <Text style={s.total}>{formatCents(total)}</Text>
                <Text style={s.fine}>Available across {owned.filter(card => card.status === 'active').length} {owned.filter(card => card.status === 'active').length === 1 ? 'card' : 'cards'}, each at its own store</Text>
                {owned.map(renderCard)}
              </>
            ) : null}
            {sent.length > 0 ? (
              <>
                <Text style={[s.label, { marginTop: SP.lg }]}>Sent</Text>
                {sent.map(renderCard)}
              </>
            ) : null}
          </>
        )}
      </View>
    </BrandthreadScreen>
  );
}

function makeStyles(ck: CheckoutColors) {
  return StyleSheet.create({
    addRow: { flexDirection: 'row', alignItems: 'flex-start', gap: SP.sm, marginBottom: SP.xs },
    checkRow: { alignItems: 'flex-start', gap: SP.xs, marginBottom: SP.lg },
    balanceResult: { fontFamily: FONT.semibold, fontSize: FS.base, color: ck.text },
    add: { marginTop: SP.lg, minWidth: 84 },
    center: { alignItems: 'center', paddingTop: SP.xl, gap: SP.xs },
    emptyTitle: { fontFamily: FONT.semibold, fontSize: FS.md, color: ck.text },
    label: { fontFamily: FONT.semibold, fontSize: FS.xs, color: ck.muted },
    total: { fontVariant: ['tabular-nums'],  fontFamily: FONT.bold, fontSize: 34, color: ck.text, marginTop: SP.xs },
    fine: { fontFamily: FONT.regular, fontSize: FS.sm, lineHeight: 18, color: ck.muted },
    cardWrap: { marginTop: SP.md },
    history: { paddingTop: SP.sm, gap: SP.sm },
    historyRow: { flexDirection: 'row', alignItems: 'center', gap: SP.sm, paddingVertical: SP.xs },
    historyLabel: { fontFamily: FONT.medium, fontSize: FS.base, color: ck.text },
    historyAmount: { fontFamily: FONT.semibold, fontSize: FS.base, color: ck.text, fontVariant: ['tabular-nums'] },
  });
}
