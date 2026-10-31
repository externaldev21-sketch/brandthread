import React from 'react';
import { View } from 'react-native';
export const schedule = {
  platformFeeBps: 1275, processing: { bps: 299, fixedCents: 30 },
};
export const useFeeSchedule = () => schedule;
export const retryFeeSchedule = () => {};
export const useAppTheme = () => ({
  theme: { background: '#000', card: '#000', text: '#fff', muted: '#aaa', subtle: '#888', border: '#333' },
});
export const ScreenHeader = () => null;
export const RetryRow = () => null;
export const Icon = () => <View style={{ width: 16, height: 16, flexShrink: 0 }} />;
