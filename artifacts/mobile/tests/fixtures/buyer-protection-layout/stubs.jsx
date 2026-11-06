import React from 'react';
import { Modal, ScrollView, View } from 'react-native';
export { Icon, useAppTheme } from '../fees-layout/stubs';
export const useRouter = () => ({ push() {} });
export const FontAwesome = () => null;
export const useCheckoutColors = () => ({
  text: '#fff', muted: '#aaa', divider: '#333',
});

// Only sheet chrome is replaced: the real ReviewLegal/BuyerProtectionSheet
// owns all text and open/close state. Native sheet scrolling is separately
// guarded in buyer-protection-layout.test.ts.
export function BottomSheet({ visible, onClose, children, testID }) {
  return <Modal visible={visible} transparent onRequestClose={onClose}>
    <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#0008' }}>
      <View testID={testID} style={{ maxHeight: '88%', backgroundColor: '#000' }}>
        <ScrollView style={{ flexShrink: 1 }} testID="disclosure-scroll">{children}</ScrollView>
      </View>
    </View>
  </Modal>;
}
