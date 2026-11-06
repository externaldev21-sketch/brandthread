import React from 'react';
import { createRoot } from 'react-dom/client';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { BuyerProtectionNote } from '../../../components/BuyerProtectionNote';
import { ReviewLegal } from '../../../components/checkout/OrderReview';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'product';
const preorder = params.get('preorder') !== 'false';
function Fixture() {
  const [paid, setPaid] = React.useState(false);
  return <View testID="layout-fixture" style={{ height: '100dvh', backgroundColor: '#000' }}>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16 }}>
      <Text style={{ color: '#fff', fontSize: 16 }}>{mode === 'product' ? 'Product detail' : mode === 'order' ? 'Order detail' : 'Review & Pay'}</Text>
      {mode !== 'checkout' ? <BuyerProtectionNote preorder={preorder} /> : null}
      <Text testID="content-end" style={{ color: '#fff', fontSize: 14 }}>End of order information</Text>
    </ScrollView>
    <View style={{ padding: 16, gap: 10 }}>
      <Pressable testID="checkout-control" onPress={() => setPaid(true)} style={{ padding: 12, backgroundColor: '#fff' }}>
        <Text style={{ fontSize: 14, textAlign: 'center' }}>{paid ? 'Control reached' : mode === 'checkout' ? 'Pay' : mode === 'product' ? 'Buy now' : 'Contact seller'}</Text>
      </Pressable>
      {mode === 'checkout' ? <ReviewLegal preorder={preorder} /> : null}
    </View>
  </View>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
