import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { convertSizeChartUnit } from '../lib/sizeChartUnits';
import { toMetric, toDisplay } from '../lib/measurementUnits';
import { formatDate as chatDate } from '../lib/chatGrouping';
import { fmtChangePct, fmtDate, fmtDateLong, fmtDateTime, fmtRelative, getInitials } from '../lib/format';
import { computeMetricChange } from '../lib/sellerMetricChange';

afterEach(() => vi.useRealTimers());

describe('size chart input conversion', () => {
  it.each([
    ['28 1/2', '72.5'], ['28½', '72.5'], ['½', '1.5'], ['36,5', '92.5'],
    ['36–38', '91.5-96.5'], ['36—38', '91.5-96.5'], ['28½–30 1/2', '72.5-77.5'],
    [' 28 1/2 ', '72.5'], ['28 1/0', '28 1/0'], ['Relaxed', 'Relaxed'], ['28 ish', '28 ish'],
    ['36–38–40', '36–38–40'], ['  unknown  ', '  unknown  '],
  ])('converts %s without relabeling unparseable text', (input, expected) => {
    const chart = { unit: 'inches' as const, columns: ['Chest'], rows: [{ size: 'M', values: [input] }] };
    expect(convertSizeChartUnit(chart, 'cm').rows[0].values[0]).toBe(expected);
    expect(chart.rows[0].values[0]).toBe(input);
  });
  it('also converts fractions and comma decimals from cm to inches', () => {
    const chart = { unit: 'cm' as const, columns: ['Chest'], rows: [{ size: 'M', values: ['76,2', '76½–81,28'] }] };
    expect(convertSizeChartUnit(chart, 'inches').rows[0].values).toEqual(['30', '30-32']);
  });
});

describe('measurement precision', () => {
  it.each(['150', '160', '150.5', '160.1'])('round-trips %s lb after JSON persistence', input => {
    const units = { length: 'cm' as const, weight: 'lb' as const };
    const kg = toMetric('weight', input, units);
    expect(typeof kg).toBe('number');
    expect(toDisplay('weight', JSON.parse(JSON.stringify(kg)), units)).toBe(input);
    expect(kg).toBe(Math.round(Number(input) * 0.45359237 * 100) / 100);
  });
  it('does not change length precision', () => {
    expect(toMetric('length', '28.5', { length: 'in', weight: 'lb' })).toBe(72.4);
  });
});

describe('chat day dividers', () => {
  it('includes the year outside the current year', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    expect(chatDate(new Date('2025-01-05T12:00:00Z').getTime())).toContain('2025');
    expect(chatDate(new Date('2026-01-05T12:00:00Z').getTime())).not.toContain('2026');
  });
  it.each([
    ['2026-03-09T12:00:00-04:00', '2026-03-08T12:00:00-04:00'],
    ['2026-11-02T12:00:00-05:00', '2026-11-01T12:00:00-05:00'],
  ])('recognizes Yesterday after the DST change at %s', (now, then) => {
    // Isolate the real timezone in a child so this test works in UTC CI too.
    const source = readFileSync(new URL('../lib/chatGrouping.ts', import.meta.url), 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext } }).outputText;
    const moduleUrl = `data:text/javascript,${encodeURIComponent(js)}`;
    const result = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { formatDate } from ${JSON.stringify(moduleUrl)};
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [${JSON.stringify(now)}])); }
      };
      console.log(formatDate(RealDate.parse(${JSON.stringify(then)})));
    `], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' });
    expect(result.trim()).toBe('Yesterday');
  });
});

describe('shared formatting', () => {
  it.each([
    ['🔥 Fire Brand', 'FB'], ['(Kai) Lee', 'KL'], ['😀', '?'], ['@Maya #2', 'M2'],
    ['𐐀 Kai', '𐐀K'], ['', '?'],
  ])('keeps avatar initials Unicode-safe for %s', (input, expected) => {
    expect(getInitials(input)).toBe(expected);
  });
  it.each([undefined, null, '', 'bad', new Date(NaN)])('hides invalid or missing dates: %s', value => {
    expect(fmtDate(value)).toBe('');
    expect(fmtDateLong(value)).toBe('');
    expect(fmtDateTime(value)).toBe('');
    expect(fmtRelative(value)).toBe('');
  });
  it('shows a date for any future timestamp and keeps recent past relative', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
    for (const advance of [1, 1000, 7 * 86400000]) {
      const future = new Date(Date.now() + advance);
      expect(fmtRelative(future)).toBe(fmtDate(future));
    }
    expect(fmtRelative(new Date(Date.now() - 1000))).toBe('just now');
    expect(fmtDateTime(new Date())).not.toBe('');
  });
  it('normalizes rounded zero without losing nonzero signs', () => {
    expect(fmtChangePct(-0.001)).toBe('0.0%');
    expect(fmtChangePct(0.001)).toBe('0.0%');
    expect(fmtChangePct(-0)).toBe('0.0%');
    expect(fmtChangePct(-0.1)).toBe('-0.1%');
    expect(fmtChangePct(0.1)).toBe('+0.1%');
  });
});

describe('negative metric baselines', () => {
  it.each([
    [50, -100, 'up', 150], [-50, -100, 'up', 50], [-150, -100, 'down', -50],
    [-100, -100, 'flat', 0], [-50, 0, 'down', null], [50, 0, 'up', null],
  ] as const)('compares %s against %s by value, not denominator sign', (current, previous, direction, percent) => {
    expect(computeMetricChange(current, previous)).toEqual({ direction, percent });
  });
});
