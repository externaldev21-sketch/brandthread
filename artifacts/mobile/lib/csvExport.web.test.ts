// Run the real CSV and download helpers in Node; only platform APIs are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCsv, exportCsvFile } from './csvExport';
import { ordersToCsv } from './orderBulk';
import { File } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-file-system', () => ({ File: vi.fn(), Paths: {} }));
vi.mock('expo-sharing', () => ({
  isAvailableAsync: vi.fn(),
  shareAsync: vi.fn(),
}));

const ordersHeader = 'Order #,Customer,Email,Date,Status,Payment,Fulfillment,Items,Total,Carrier,Tracking\r\n';
// Same columns and buildCsv call as the Products screen; no escaping logic here.
const productsHeader = ['Product', 'Status', 'Variants', 'Price', 'Inventory'];

function ordersCsv(value: string) {
  return ordersToCsv([{
    id: 'selected',
    orderNumber: '#selected',
    createdAt: '2026-01-15T12:00:00', // local noon avoids timezone-dependent dates
    status: 'pending',
    paymentStatus: 'paid',
    customer: { name: value, email: value },
    payment: { totalCents: 123456 },
    listItemCount: 3,
    lineItems: [],
    shipments: [{ carrier: 'UPS', trackingNumber: value }],
  }], () => '$1,234.56');
}

const exportCases = [
  {
    prefix: 'orders',
    title: 'Export orders',
    csv: ordersCsv,
    expected: (cell: string) =>
      ordersHeader + `#selected,${cell},${cell},1/15/2026,pending,paid,unfulfilled,3,"$1,234.56",UPS,${cell}\r\n`,
    empty: () => ordersToCsv([], () => ''),
    header: ordersHeader,
  },
  {
    prefix: 'products',
    title: 'Export products',
    csv: (value: string) => buildCsv(productsHeader, [[value, 'draft', 2, '$12.50', 7]]),
    expected: (cell: string) => `Product,Status,Variants,Price,Inventory\r\n${cell},draft,2,$12.50,7\r\n`,
    empty: () => buildCsv(productsHeader, []),
    header: 'Product,Status,Variants,Price,Inventory\r\n',
  },
];

const anchor = {
  href: '',
  download: '',
  click: vi.fn(),
  remove: vi.fn(),
};
const appendChild = vi.fn();
const createElement = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 6, 12));
  anchor.href = '';
  anchor.download = '';
  createElement.mockReturnValue(anchor);
  vi.stubGlobal('document', { createElement, body: { appendChild } });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:seller-csv');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function download(prefix: string, csv: string, title: string): Promise<Blob> {
  // Do not mock saveExportFile: exercise its web branch and inspect its real Blob.
  expect(await exportCsvFile(prefix, csv, title)).toBe(true);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0];
  expect(blob).toBeInstanceOf(Blob);
  if (!(blob instanceof Blob)) throw new Error('Download did not receive a Blob');
  expect(blob.type).toBe('text/csv');
  expect(createElement).toHaveBeenCalledExactlyOnceWith('a');
  expect(appendChild).toHaveBeenCalledExactlyOnceWith(anchor);
  expect(anchor.href).toBe('blob:seller-csv');
  expect(anchor.download).toBe(`${prefix}-2026-11-06.csv`);
  expect(anchor.click).toHaveBeenCalledTimes(1);
  expect(anchor.remove).toHaveBeenCalledTimes(1);
  expect(appendChild.mock.invocationCallOrder[0]).toBeLessThan(anchor.click.mock.invocationCallOrder[0]);
  expect(anchor.click.mock.invocationCallOrder[0]).toBeLessThan(anchor.remove.mock.invocationCallOrder[0]);
  expect(File).not.toHaveBeenCalled();
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled();
  expect(Sharing.shareAsync).not.toHaveBeenCalled();

  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  vi.advanceTimersByTime(999);
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:seller-csv');
  expect(vi.getTimerCount()).toBe(0);
  return blob;
}

describe.each(exportCases)('$prefix CSV browser delivery', ({ prefix, title, csv, expected, empty, header }) => {
  it.each(['=', '+', '-', '@', '\t', '\r'])('downloads safely escaped UTF-8 cells starting with %j', async danger => {
    const blob = await download(prefix, csv(`${danger}Café 🧵,"quoted"\nnext\rline`), title);
    // Literal serialized expectation, not a second escaping implementation.
    const expectedCsv = expected(`"'${danger}Café 🧵,""quoted""\nnext\rline"`);
    expect(await blob.text()).toBe(expectedCsv);
    // Blob.text() strips a UTF-8 BOM, so inspect the bytes as well as the text.
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(Buffer.from(`\uFEFF${expectedCsv}`, 'utf8'));
  });

  it('preserves ordinary Unicode, quotes, commas and CR/LF inside a cell', async () => {
    const blob = await download(prefix, csv('Café 🧵,"quoted"\nnext\rline'), title);
    expect(await blob.text()).toBe(expected('"Café 🧵,""quoted""\nnext\rline"'));
  });

  it('delivers unchanged headers and a final CRLF for an empty export', async () => {
    const blob = await download(prefix, empty(), title);
    expect(await blob.text()).toBe(header);
  });

  it('includes exactly one UTF-8 BOM before the existing headers for Excel', async () => {
    const blob = await download(prefix, csv('Café 🧵'), title);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(Buffer.from(bytes)).toEqual(Buffer.from(`\uFEFF${expected('Café 🧵')}`, 'utf8'));
  });
});
