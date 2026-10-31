/**
 * Real RN Web flex/text measurement, with explicit native-style font scaling.
 * Changing html font-size alone does NOT scale React Native's pixel-based fonts.
 */
import React from 'react';
import * as Native from 'react-native-web';
import { withSystemFont } from '../../../lib/systemFont';
export * from 'react-native-web';

export const fontScale = Number(new URLSearchParams(location.search).get('scale') ?? 1);
export function useWindowDimensions() {
  return { ...Native.useWindowDimensions(), fontScale };
}
function scaled(Component) {
  return React.forwardRef(({ style, ...props }, ref) => {
    const flattened = Native.StyleSheet.flatten(style) ?? {};
    return <Component {...props} ref={ref} style={[withSystemFont(style), { fontSize: (flattened.fontSize ?? 14) * fontScale }]} />;
  });
}
export const Text = scaled(Native.Text);
export const TextInput = scaled(Native.TextInput);
