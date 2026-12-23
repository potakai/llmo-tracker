'use client'

import {
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import type { KeywordTrendRow } from '@/lib/keyword-trend'

const shortDate = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v)}%`)

/** 競合の線の色（自社の黄色・AI の色と見分けられるもの） */
const COMPETITOR_COLORS = ['#7a8aa8', '#9cc3ec', '#c48a6a', '#8fb98a', '#b48ac4']

/**
 * キーワード 1 つの推移。左の軸が Google の順位（上が 1 位）、右の軸が ChatGPT・Gemini の言及率（%）。
 * 順位は上位に入った日だけ点を打ち、入っていない日は線を切る。言及率も、回答がない日は線を切る
 */
export function KeywordTrendChart(props: {
  rows: KeywordTrendRow[]
  competitors: { id: string; name: string }[]
}) {
  const { rows, competitors } = props
  const dot = { r: 2.5 }
  // 言及率も点を打つ（回答が 1 日分しかなくても見えるように）
  const rateDot = { r: 1.5 }
  return (
    <div className="h-80 w-full">
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 8, right: 0, bottom: 0, left: -12 }}>
          <CartesianGrid stroke="var(--color-rule)" vertical={false} />
          <XAxis
            dataKey="date"
            tickFormatter={shortDate}
            tick={{ fill: 'var(--color-ink-soft)', fontSize: 12 }}
            tickLine={false}
            axisLine={{ stroke: 'var(--color-rule)' }}
            minTickGap={24}
          />
          <YAxis
            yAxisId="rank"
            reversed
            domain={[0.5, 10.5]}
            ticks={[1, 3, 5, 7, 10]}
            allowDataOverflow
            tickFormatter={(v) => `${v}位`}
            tick={{ fill: 'var(--color-ink-soft)', fontSize: 12 }}
            tickLine={false}
            axisLine={false}
          />
          <YAxis
            yAxisId="rate"
            orientation="right"
            domain={[0, 100]}
            ticks={[0, 50, 100]}
            tickFormatter={(v) => `${v}%`}
            tick={{ fill: 'var(--color-ink-soft)', fontSize: 12 }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            // すべての線が空の日（上位外で AI の回答もない日）も、「結果なし」などを見られるようにする
            filterNull={false}
            content={({ active, payload }) => {
              const row = payload?.[0]?.payload as KeywordTrendRow | undefined
              if (!active || !row) return null
              return (
                <div className="panel px-3 py-2 text-sm shadow-sm">
                  <p className="font-bold">{shortDate(row.date)}</p>
                  <p className="num font-bold">Google（御社）{row.labels.brand}</p>
                  {competitors.map((c) => (
                    <p key={c.id} className="num">
                      Google（{c.name}）{row.labels.competitors[c.id] ?? '—'}
                    </p>
                  ))}
                  <p className="num text-openai">ChatGPT の言及率 {pct(row.openai)}</p>
                  <p className="num text-gemini">Gemini の言及率 {pct(row.gemini)}</p>
                </div>
              )
            }}
          />
          <Legend wrapperStyle={{ fontSize: 12 }} />
          <Line
            yAxisId="rank"
            dataKey="brand"
            name="Google の順位（御社）"
            stroke="var(--color-own)"
            strokeWidth={3}
            dot={dot}
            connectNulls={false}
            isAnimationActive={false}
          />
          {competitors.map((c, i) => (
            <Line
              key={c.id}
              yAxisId="rank"
              dataKey={(row: KeywordTrendRow) => row.competitors[c.id] ?? null}
              name={`Google の順位（${c.name}）`}
              stroke={COMPETITOR_COLORS[i % COMPETITOR_COLORS.length]}
              strokeWidth={1.5}
              dot={dot}
              connectNulls={false}
              isAnimationActive={false}
            />
          ))}
          <Line
            yAxisId="rate"
            dataKey="openai"
            name="ChatGPT の言及率"
            stroke="var(--color-openai)"
            strokeDasharray="5 3"
            dot={rateDot}
            connectNulls={false}
            isAnimationActive={false}
          />
          <Line
            yAxisId="rate"
            dataKey="gemini"
            name="Gemini の言及率"
            stroke="var(--color-gemini)"
            strokeDasharray="5 3"
            dot={rateDot}
            connectNulls={false}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
