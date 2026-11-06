/**
 * Shows the "What's new" sheet once per account after an update
 * (lib/whatsNew.ts decides). It waits for a signed-in account to land on a
 * home tab, and takes the first-run tips slot while open so a tip never
 * stacks on top of it.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSegments } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { WHATS_NEW, whatsNewForAudience } from '@/content/whatsNew';
import { useRole } from '@/contexts/RoleContext';
import { markWhatsNewSeen, readLastSeenWhatsNew, whatsNewDecision } from '@/lib/whatsNew';
import { useFirstRunTipsController } from '@/contexts/FirstRunTipsContext';
import { WhatsNewSheet } from './WhatsNewSheet';

const SLOT_ID = 'whats-new';
const SETTLE_MS = 800;

export function WhatsNewHost() {
  const { isSignedIn, userId } = useAuth();
  const { role, isLoaded: roleLoaded } = useRole();
  const notes = useMemo(() => whatsNewForAudience(WHATS_NEW, role ?? 'buyer'), [role]);
  const segments = useSegments();
  const tips = useFirstRunTipsController();
  const [visible, setVisible] = useState(false);
  // The shared BottomSheet also calls onClose when its (hidden) close
  // animation settles on mount, so only a sheet this host opened counts.
  const openRef = useRef(false);
  const [checkedFor, setCheckedFor] = useState<string | null>(null);
  const onHomeTab = segments[0] === '(tabs)' || segments[0] === '(buyer)';

  useEffect(() => {
    if (!isSignedIn || !userId || !roleLoaded || !role || !onHomeTab || checkedFor === userId) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const lastSeen = await readLastSeenWhatsNew(userId);
      if (cancelled) return;
      const decision = whatsNewDecision(lastSeen, notes);
      if (decision === 'record-silently' || !notes.items.length) markWhatsNewSeen(userId, notes.id);
      if (decision === 'show' && notes.items.length) {
        // A first-run tip holds the slot: wait for it to finish (this effect
        // re-runs when the tips controller changes).
        if (!tips.claim(SLOT_ID)) return;
        openRef.current = true;
        setVisible(true);
      }
      setCheckedFor(userId);
    }, SETTLE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isSignedIn, userId, roleLoaded, role, notes, onHomeTab, checkedFor, tips]);

  const close = () => {
    if (!openRef.current) return;
    openRef.current = false;
    setVisible(false);
    if (userId) {
      markWhatsNewSeen(userId, WHATS_NEW.id);
      setCheckedFor(userId);
    }
    tips.release(SLOT_ID);
  };

  return <WhatsNewSheet visible={visible} notes={notes} onClose={close} />;
}
