import type { SizeChartData } from '@/lib/sizeChartTypes';

const CM_PER_INCH = 2.54;

function convertCell(value: string, factor: number): string {
  const fractions: Record<string, string> = {
    '¼': '1/4', '½': '1/2', '¾': '3/4', '⅐': '1/7', '⅑': '1/9', '⅒': '1/10',
    '⅓': '1/3', '⅔': '2/3', '⅕': '1/5', '⅖': '2/5', '⅗': '3/5', '⅘': '4/5',
    '⅙': '1/6', '⅚': '5/6', '⅛': '1/8', '⅜': '3/8', '⅝': '5/8', '⅞': '7/8',
  };
  const parts = value.replace(/,/g, '.').replace(/[¼½¾⅐⅑⅒⅓⅔⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞]/g, ch => ` ${fractions[ch]}`)
    .trim().split(/\s*[-–—]\s*/);
  if (parts.length > 2) return value;
  const numbers = parts.map(part => {
    const fraction = part.trim().match(/^(?:(\d+)\s+)?(\d+)\s*\/\s*(\d+)$/);
    if (fraction) return Number(fraction[3]) > 0
      ? Number(fraction[1] ?? 0) + Number(fraction[2]) / Number(fraction[3]) : NaN;
    return /^\d+(?:\.\d+)?$/.test(part.trim()) ? Number(part.trim()) : NaN;
  });
  if (numbers.some(n => !Number.isFinite(n * factor))) return value;
  const fmt = (n: number) => String(Math.round(n * factor * 2) / 2);
  return numbers.map(fmt).join('-');
}

/** Uses the same 0.5 rounding as api-server lib/sizeChart.ts#convertSizeChartUnit. */
export function convertSizeChartUnit(chart: SizeChartData, to: 'inches' | 'cm'): SizeChartData {
  const from = chart.unit === 'cm' ? 'cm' : 'inches';
  if (from === to) return { ...chart, unit: to };
  const factor = to === 'cm' ? CM_PER_INCH : 1 / CM_PER_INCH;
  return {
    ...chart,
    unit: to,
    rows: chart.rows.map((r) => ({ size: r.size, values: r.values.map((v) => convertCell(v, factor)) })),
  };
}

export function chartSummary(chart: SizeChartData): string {
  const sizes = chart.rows.length;
  const cols = chart.columns.length;
  return `${sizes} size${sizes === 1 ? '' : 's'} · ${cols} measurement${cols === 1 ? '' : 's'}`;
}
