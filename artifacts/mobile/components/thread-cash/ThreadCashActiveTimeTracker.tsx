/**
 * Daily Thread Cash reward, earned by active time rather than a button tap.
 * While a signed-in buyer has the app in the foreground, this headless
 * component accumulates seconds (persisted per buyer-local calendar day, so
 * relaunching the app continues the same day's count). It pings the server
 * roughly once a minute (a heartbeat — the abuse guard the server checks
 * before paying out) and, once the day's cumulative active time reaches 7
 * minutes, calls the claim endpoint once. A successful claim plays the
 * money-burst celebration; there is no countdown or any other UI — the
 * timer is entirely silent.
 *
 * Paused whenever the app is backgrounded (native) or the tab is hidden
 * (web) — `AppState` covers both via react-native-web.
 */
import React, { useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '@clerk/expo';
import { createDailyProof, isDailyAttestationSupported } from '@/lib/threadCashAttestation';
import { useApi } from '@/lib/api';
import { useFeatureFlag } from '@/contexts/FeatureFlagContext';
import { useCelebrateThreadCash } from './CelebrationHost';

export const THREAD_CASH_ACTIVE_SECONDS_GOAL = 420; // 7 minutes
const HEARTBEAT_INTERVAL_SECONDS = 60;
const TICK_MS = 1000;
const PERSIST_EVERY_TICKS = 5;

const STATE_KEY_PREFIX = 'bt:thread-cash:active-time:v1';

type PersistedDayState = {
  localDate: string;
  activeSeconds: number;
  serverActiveSeconds?: number;
  lastHeartbeatSeconds: number;
  claimed: boolean;
};

function localDateString(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  }
}

export function ThreadCashActiveTimeTracker() {
  const { userId } = useAuth();
  const api = useApi();
  const threadCashEnabled = useFeatureFlag('threadCash');
  const celebrateThreadCash = useCelebrateThreadCash();

  const dayStateRef = useRef<PersistedDayState | null>(null);
  const tickCountRef = useRef(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const claimingRef = useRef(false);

  useEffect(() => {
    if (!threadCashEnabled || !userId || !isDailyAttestationSupported()) return;
    let active = true;
    // Per-account state: never let the previous account's day (or tick
    // count) carry into this one — e.g. a tick that runs before this
    // account's stored day has loaded would otherwise add to, and persist
    // under this account's key, the previous account's seconds.
    dayStateRef.current = null;
    tickCountRef.current = 0;
    const storageKey = `${STATE_KEY_PREFIX}:${userId}`;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    async function loadDayState(): Promise<PersistedDayState> {
      const today = localDateString(new Date(), timezone);
      try {
        const raw = await AsyncStorage.getItem(storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as PersistedDayState;
          if (parsed.localDate === today) return { ...parsed, serverActiveSeconds: 0 };
        }
      } catch {
        // Corrupt/missing persisted state — start fresh for today.
      }
      return { localDate: today, activeSeconds: 0, lastHeartbeatSeconds: 0, claimed: false };
    }

    async function persist(state: PersistedDayState) {
      try { await AsyncStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* best-effort */ }
    }

    async function sendHeartbeatIfDue(state: PersistedDayState, initial = false) {
      if (!initial && state.activeSeconds - state.lastHeartbeatSeconds < HEARTBEAT_INTERVAL_SECONDS) return;
      state.lastHeartbeatSeconds = state.activeSeconds;
      try {
        const proof = await createDailyProof(api.threadCash, userId!, 'heartbeat');
        if (!active) return;
        const progress = await api.threadCash.dailyHeartbeat({ proof });
        if (!active) return;
        state.serverActiveSeconds = progress.activeSeconds ?? 0;
      } catch {
        // Offline/transient — the next tick will retry once the threshold is crossed again.
      }
    }

    async function tryClaim(state: PersistedDayState) {
      if (state.claimed || claimingRef.current || (state.serverActiveSeconds ?? 0) < THREAD_CASH_ACTIVE_SECONDS_GOAL) return;
      claimingRef.current = true;
      try {
        const proof = await createDailyProof(api.threadCash, userId!, 'claim');
        if (!active) return;
        const result = await api.threadCash.dailyClaim({ timezone, proof });
        if (!active) return;
        state.claimed = true;
        await persist(state);
        const totalEarned = result.earnedCents + result.streakBonusCents;
        if (totalEarned > 0 && active) {
          celebrateThreadCash({ amount: totalEarned, from: 'Daily reward' });
        }
      } catch (error: any) {
        // Already claimed today (409) — treat as claimed so we stop trying.
        // Not enough heartbeats yet, or offline — leave claimed=false and
        // retry on a later tick once more heartbeats have landed.
        if (error?.code === 'THREAD_CASH_ALREADY_CHECKED_IN') {
          state.claimed = true;
          await persist(state);
        }
      } finally {
        claimingRef.current = false;
      }
    }

    function stopInterval() {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }

    let ticking = false;
    function startInterval() {
      if (intervalRef.current) return;
      if (dayStateRef.current) void sendHeartbeatIfDue(dayStateRef.current, true);
      intervalRef.current = setInterval(() => {
        void (async () => {
          if (!active || ticking) return;
          ticking = true;
          try {
          const today = localDateString(new Date(), timezone);
          let state = dayStateRef.current;
          if (!state || state.localDate !== today) {
            state = await loadDayState();
            if (!active) return;
          }
          if (!state.claimed) {
            state.activeSeconds += TICK_MS / 1000;
          }
          dayStateRef.current = state;
          tickCountRef.current += 1;

          if (tickCountRef.current % PERSIST_EVERY_TICKS === 0) {
            await persist(state);
            if (!active) return;
          }
          await sendHeartbeatIfDue(state);
          if (!active) return;
          await tryClaim(state);
          } finally { ticking = false; }
        })();
      }, TICK_MS);
    }

    void (async () => {
      const loaded = await loadDayState();
      if (!active) return;
      // A tick may have loaded today's state first; keep the one in use.
      if (!dayStateRef.current) dayStateRef.current = loaded;
      if (AppState.currentState === 'active') startInterval();
    })();

    const onChange = (status: AppStateStatus) => {
      if (status === 'active') {
        startInterval();
      } else {
        stopInterval();
        if (dayStateRef.current) void persist(dayStateRef.current);
      }
    };
    const subscription = AppState.addEventListener('change', onChange);

    return () => {
      active = false;
      stopInterval();
      subscription.remove();
      if (dayStateRef.current) void persist(dayStateRef.current);
    };
  }, [api, celebrateThreadCash, threadCashEnabled, userId]);

  return null;
}
