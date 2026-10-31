import React from 'react';
import { createRoot } from 'react-dom/client';
import { View } from 'react-native';
import FeesScreen from '../../../app/fees';
import { FeeBreakdown } from '../../../components/money/FeeBreakdown';
import { schedule } from './stubs';

const mode = new URLSearchParams(location.search).get('mode');
createRoot(document.getElementById('root')).render(
  <View testID="layout-fixture" style={{ padding: 16, backgroundColor: '#000' }}>
    {mode === 'screen' ? <FeesScreen /> : (
      <FeeBreakdown
        priceCents={99999999}
        shippingCents={123456}
        schedule={schedule}
        flat={mode === 'flat'}
        collapsible={mode === 'collapsible'}
      />
    )}
  </View>,
);
