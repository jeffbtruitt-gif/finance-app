/**
 * Month-by-month value of one balance sheet item, with its loan overlaid when
 * it has one. Dots mark months with an entered value; months without a dot
 * carry the last value forward.
 */

import { useMemo } from 'react';
import { CHART, HChart, compactUsd, fmtUsd, tipHtml, type Highcharts } from '@/lib/highcharts';

export interface ItemTrendPoint {
  label: string;
  value: number | null;
  entered: boolean;
  loan: number | null;
}

export function ItemTrendChart({
  points,
  name,
  color,
  loanName,
}: {
  points: ItemTrendPoint[];
  name: string;
  color: string;
  loanName: string | null;
}) {
  const options = useMemo<Highcharts.Options>(
    () => ({
      chart: { height: 300 },
      legend: { enabled: loanName != null },
      xAxis: {
        categories: points.map((p) => p.label),
        tickInterval: Math.max(1, Math.ceil(points.length / 12)),
        crosshair: { color: '#cbd5e1', dashStyle: 'Dash', width: 1 },
      },
      yAxis: { labels: { formatter() { return compactUsd(Number(this.value)); } } },
      tooltip: {
        shared: true,
        formatter() {
          const hovered = (this as unknown as { points?: Highcharts.Point[] }).points?.[0] ?? this;
          const p = points[(hovered as Highcharts.Point).index];
          if (!p) return '';
          const rows = [];
          if (p.value != null) {
            rows.push({ label: p.entered ? name : `${name} (carried forward)`, value: fmtUsd(p.value), color });
          }
          if (loanName && p.loan != null) {
            rows.push({ label: loanName, value: fmtUsd(p.loan), color: CHART.neg });
            if (p.value != null) rows.push({ label: 'Equity', value: fmtUsd(p.value - p.loan) });
          }
          return tipHtml(p.label, rows);
        },
      },
      series: [
        {
          type: 'line',
          name,
          color,
          lineWidth: 2.5,
          marker: { symbol: 'circle' },
          data: points.map((p) => ({
            y: p.value,
            marker: { enabled: p.entered || points.length === 1, radius: 4 },
          })),
        },
        ...(loanName
          ? [
              {
                type: 'line' as const,
                name: loanName,
                color: CHART.neg,
                dashStyle: 'ShortDash' as const,
                lineWidth: 2,
                marker: { enabled: points.length === 1, symbol: 'circle' },
                data: points.map((p) => p.loan),
              },
            ]
          : []),
      ],
    }),
    [points, name, color, loanName],
  );
  return <HChart options={options} />;
}
