'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import type {
  UTCTimestamp,
  IChartApi,
  ISeriesApi,
  CandlestickData,
} from 'lightweight-charts'
import { formatTokenPrice } from '@/lib/format'
import {
  apiClientV2,
  createSocketClientV2,
  type V2Candle,
  type V2CandleInterval,
} from '@/lib/api/client-v2'
import { formatEther } from 'viem'

const timeframes: V2CandleInterval[] = ['1m', '5m', '15m', '1h', '4h', '1d']

type ChartMode = 'price' | 'mcap'

interface OhlcState {
  open: number
  high: number
  low: number
  close: number
  change: number
}

interface PriceChartV2Props {
  tokenAddress: string
  tokenSymbol: string
  /** Unused — kept for prop compatibility with callers. Supply is now read from
   *  each candle so historic MCap values are accurate. */
  virtualSupply?: number
  isDead?: boolean
}

// Readable price formatter for very small numbers (e.g. 0.0000000081 → 0.0{8}81)
function formatChartPrice(price: number): string {
  if (price === 0) return '0'
  if (price < 0.0001) {
    const str = price.toFixed(18)
    const match = str.match(/^0\.(0+)([1-9]\d{0,3})/)
    if (match) return `0.0{${match[1].length}}${match[2]}`
  }
  if (price < 1) return price.toFixed(6)
  if (price < 1000) return price.toFixed(2)
  return price.toLocaleString('en-US', { maximumFractionDigits: 0 })
}

function weiToNumber(wei: string): number {
  if (!wei || wei === '0') return 0
  try { return Number(formatEther(BigInt(wei))) } catch { return 0 }
}

interface DisplayCandle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

/**
 * Convert a backend candle into chart units.
 *  - price mode: ohlc straight from priceOHLC.
 *  - mcap mode: per-tick supply matters, so we compute price × supply at each
 *    of the four OHLC anchor points and take min/max for high/low. This is
 *    bounded and accurate at open/close (where price and supply are from the
 *    same trade); high/low is the tightest envelope we can build from the
 *    materialized OHLC pair.
 */
function toDisplay(c: V2Candle, mode: ChartMode): DisplayCandle {
  const pO = weiToNumber(c.priceOpen)
  const pH = weiToNumber(c.priceHigh)
  const pL = weiToNumber(c.priceLow)
  const pC = weiToNumber(c.priceClose)
  const vol = weiToNumber(c.volumeMon)
  if (mode === 'price') {
    return { time: c.bucketStart, open: pO, high: pH, low: pL, close: pC, volume: vol }
  }
  const sO = weiToNumber(c.supplyOpen)
  const sH = weiToNumber(c.supplyHigh)
  const sL = weiToNumber(c.supplyLow)
  const sC = weiToNumber(c.supplyClose)
  const open = pO * sO
  const close = pC * sC
  const candidates = [open, close, pH * sH, pH * sL, pL * sH, pL * sL]
  return {
    time: c.bucketStart,
    open,
    high: Math.max(...candidates),
    low: Math.min(...candidates),
    close,
    volume: vol,
  }
}

export function PriceChartV2({
  tokenAddress,
  tokenSymbol,
  isDead = false,
}: PriceChartV2Props) {
  const chartContainerRef = useRef<HTMLDivElement>(null)
  const chartApiRef       = useRef<IChartApi | null>(null)
  const candleSeriesRef   = useRef<ISeriesApi<'Candlestick'> | null>(null)
  const volumeSeriesRef   = useRef<ISeriesApi<'Histogram'>   | null>(null)
  const isChartReadyRef   = useRef(false)
  const isFirstLoadRef    = useRef(true)

  const [selectedTimeframe, setSelectedTimeframe] = useState<V2CandleInterval>('1m')
  const [chartMode, setChartMode] = useState<ChartMode>('price')
  const [ohlc, setOhlc] = useState<OhlcState>({ open: 0, high: 0, low: 0, close: 0, change: 0 })
  const [volumeSma, setVolumeSma] = useState(0)

  // Refs so the WS handler (one-shot subscription) can read the *current* tf/mode
  // without resubscribing when they change.
  const selectedTfRef = useRef<V2CandleInterval>('1m')
  const chartModeRef = useRef<ChartMode>('price')
  useEffect(() => { selectedTfRef.current = selectedTimeframe }, [selectedTimeframe])
  useEffect(() => { chartModeRef.current = chartMode }, [chartMode])

  // Keep last candle around so WS deltas know their predecessor when crossing buckets.
  const lastCandleRef = useRef<V2Candle | null>(null)

  // ── Init chart once ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!chartContainerRef.current) return
    let disposed = false
    let cleanupFn = () => {}

    const init = async () => {
      const { CandlestickSeries, ColorType, HistogramSeries, createChart } =
        await import('lightweight-charts')
      if (disposed || !chartContainerRef.current) return

      const chart = createChart(chartContainerRef.current, {
        width:  chartContainerRef.current.clientWidth,
        height: chartContainerRef.current.clientHeight,
        layout: {
          background: { type: ColorType.Solid, color: '#06080f' },
          textColor:  '#8f93a6',
          attributionLogo: false,
        },
        grid: {
          vertLines: { color: 'rgba(255,255,255,0.02)' },
          horzLines: { color: 'rgba(255,255,255,0.02)' },
        },
        rightPriceScale: {
          borderColor:  'rgba(148,163,184,0.12)',
          scaleMargins: { top: 0.1, bottom: 0.2 },
        },
        timeScale: {
          borderColor: 'rgba(255,255,255,0.05)',
          timeVisible: true,
          secondsVisible: false,
          rightOffset:    5,
          barSpacing:     8,
          minBarSpacing:  4,
        },
        crosshair: {
          mode: 1,
          vertLine: { color: 'rgba(139,92,246,0.4)', width: 1, style: 2, labelVisible: true, labelBackgroundColor: '#7c3aed' },
          horzLine: { color: 'rgba(139,92,246,0.4)', width: 1, style: 2, labelVisible: true, labelBackgroundColor: '#7c3aed' },
        },
        localization: { priceFormatter: formatChartPrice },
      })

      const candleSeries = chart.addSeries(CandlestickSeries, {
        upColor:         '#00E676',
        downColor:       '#FF5252',
        borderUpColor:   '#00E676',
        borderDownColor: '#FF5252',
        wickUpColor:     '#00E676',
        wickDownColor:   '#FF5252',
        borderVisible:    true,
        priceLineVisible: false,
        lastValueVisible: false,
        priceFormat: { type: 'price', precision: 10, minMove: 1e-10 },
      })

      const volumeSeries = chart.addSeries(HistogramSeries, {
        priceFormat:  { type: 'volume' },
        priceScaleId: '',
      })
      volumeSeries.priceScale().applyOptions({
        scaleMargins: { top: 0.8, bottom: 0 },
      })

      chart.subscribeCrosshairMove((param) => {
        if (!param.time || !param.seriesData) return
        const data = param.seriesData.get(candleSeries) as CandlestickData<UTCTimestamp> | undefined
        if (!data) return
        const o = data.open ?? 0
        const c = data.close ?? 0
        setOhlc({
          open: o,
          high: data.high ?? 0,
          low:  data.low  ?? 0,
          close: c,
          change: o > 0 ? ((c - o) / o) * 100 : 0,
        })
      })

      const observer = new ResizeObserver((entries) => {
        for (const entry of entries) {
          chart.applyOptions({
            width:  entry.contentRect.width,
            height: entry.contentRect.height,
          })
        }
      })
      observer.observe(chartContainerRef.current)

      chartApiRef.current     = chart
      candleSeriesRef.current = candleSeries
      volumeSeriesRef.current = volumeSeries
      isChartReadyRef.current = true

      cleanupFn = () => {
        observer.disconnect()
        chart.remove()
        isChartReadyRef.current = false
        chartApiRef.current     = null
        candleSeriesRef.current = null
        volumeSeriesRef.current = null
      }
    }

    init()
    return () => { disposed = true; cleanupFn() }
  }, [])

  // ── Fetch candles from backend. Key includes timeframe so TF switch refetches. ──
  const { data: candleResponse, isLoading } = useQuery({
    queryKey: ['v2-candles', tokenAddress, selectedTimeframe],
    queryFn:  () => apiClientV2.getCandles(tokenAddress, selectedTimeframe, 300),
    staleTime: 15_000,
    refetchInterval: isDead ? false : 30_000,
  })

  const candles = useMemo(() => candleResponse?.candles ?? [], [candleResponse])
  const hasData = candles.length > 0

  // ── Render candles to chart when data/mode change ──────────────────────────
  useEffect(() => {
    if (!isChartReadyRef.current || !candleSeriesRef.current || !volumeSeriesRef.current) return
    if (candles.length === 0) {
      candleSeriesRef.current.setData([])
      volumeSeriesRef.current.setData([])
      return
    }

    const display = candles.map((c) => toDisplay(c, chartMode))
    lastCandleRef.current = candles[candles.length - 1]

    candleSeriesRef.current.setData(
      display.map((c) => ({
        time:  c.time as UTCTimestamp,
        open:  c.open,
        high:  c.high,
        low:   c.low,
        close: c.close,
      })),
    )
    volumeSeriesRef.current.setData(
      display.map((c) => ({
        time:  c.time as UTCTimestamp,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(0,230,118,0.5)' : 'rgba(255,82,82,0.5)',
      })),
    )

    const last = display[display.length - 1]
    setOhlc({
      open:  last.open,
      high:  last.high,
      low:   last.low,
      close: last.close,
      change: last.open > 0 ? ((last.close - last.open) / last.open) * 100 : 0,
    })

    const last20 = display.slice(-20)
    setVolumeSma(last20.reduce((s, c) => s + c.volume, 0) / last20.length)

    if (isFirstLoadRef.current) {
      chartApiRef.current?.timeScale().fitContent()
      isFirstLoadRef.current = false
    }
  }, [candles, chartMode])

  // ── Real-time updates via WebSocket ────────────────────────────────────────
  useEffect(() => {
    if (isDead) return
    const socket = createSocketClientV2()

    socket.on('candleUpdate', (payload: {
      tokenAddress: string
      interval: V2CandleInterval
      candle: V2Candle
    }) => {
      if (payload.tokenAddress.toLowerCase() !== tokenAddress.toLowerCase()) return
      if (payload.interval !== selectedTfRef.current) return
      if (!candleSeriesRef.current || !volumeSeriesRef.current) return

      const display = toDisplay(payload.candle, chartModeRef.current)
      lastCandleRef.current = payload.candle

      candleSeriesRef.current.update({
        time:  display.time as UTCTimestamp,
        open:  display.open,
        high:  display.high,
        low:   display.low,
        close: display.close,
      })
      volumeSeriesRef.current.update({
        time:  display.time as UTCTimestamp,
        value: display.volume,
        color: display.close >= display.open ? 'rgba(0,230,118,0.5)' : 'rgba(255,82,82,0.5)',
      })
      setOhlc({
        open:  display.open,
        high:  display.high,
        low:   display.low,
        close: display.close,
        change: display.open > 0 ? ((display.close - display.open) / display.open) * 100 : 0,
      })
    })

    return () => { socket.disconnect() }
  }, [tokenAddress, isDead])

  const isPositive = ohlc.change >= 0

  return (
    <div className="rounded-xl border border-border bg-card p-4">
      {/* Header */}
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
          {/* Price / MCap toggle */}
          <div className="flex items-center gap-1">
            <button
              onClick={() => { setChartMode('price'); isFirstLoadRef.current = true }}
              className={`rounded px-3 py-1 text-xs transition-colors ${
                chartMode === 'price' ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              Price
            </button>
            <button
              onClick={() => { setChartMode('mcap'); isFirstLoadRef.current = true }}
              className={`rounded px-3 py-1 text-xs transition-colors ${
                chartMode === 'mcap' ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              MCap
            </button>
            <span className="ml-1 text-xs text-gray-600">MON</span>
          </div>

          <div className="flex items-center gap-2">
            <div className={`h-2 w-2 shrink-0 rounded-full ${isPositive ? 'bg-emerald-500' : 'bg-red-500'}`} />
            <span className="truncate text-sm text-muted-foreground">{tokenSymbol} / MON</span>
          </div>

          {hasData && (
            <>
              <div className="hidden min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs sm:flex">
                <span className="text-muted-foreground">O <span className="text-emerald-500">{formatTokenPrice(ohlc.open)}</span></span>
                <span className="text-muted-foreground">H <span className="text-foreground">{formatTokenPrice(ohlc.high)}</span></span>
                <span className="text-muted-foreground">L <span className="text-foreground">{formatTokenPrice(ohlc.low)}</span></span>
                <span className="text-muted-foreground">C <span className={isPositive ? 'text-emerald-500' : 'text-red-500'}>{formatTokenPrice(ohlc.close)}</span></span>
                <span className={`font-medium ${isPositive ? 'text-emerald-500' : 'text-red-500'}`}>
                  {isPositive ? '+' : ''}{ohlc.change.toFixed(2)}%
                </span>
              </div>
              <div className="flex items-center gap-2 text-sm sm:hidden">
                <span className="truncate font-mono font-semibold text-foreground">{formatTokenPrice(ohlc.close)}</span>
                <span className={`shrink-0 font-medium ${isPositive ? 'text-emerald-500' : 'text-red-500'}`}>
                  {isPositive ? '+' : ''}{ohlc.change.toFixed(2)}%
                </span>
              </div>
            </>
          )}
        </div>

        {/* Interval buttons */}
        <div className="-mx-1 flex max-w-full gap-1 overflow-x-auto pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:pb-0">
          {timeframes.map((tf) => (
            <Button
              key={tf}
              variant="ghost"
              size="sm"
              onClick={() => { setSelectedTimeframe(tf); isFirstLoadRef.current = true }}
              className={`h-8 shrink-0 px-2 text-xs sm:h-7 ${
                selectedTimeframe === tf
                  ? 'bg-secondary text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {tf}
            </Button>
          ))}
        </div>
      </div>

      {/* Chart area */}
      <div className="relative">
        <div ref={chartContainerRef} className="h-[320px] w-full md:h-[430px]" />
        {!hasData && !isLoading && (
          <div className="absolute inset-0 flex items-center justify-center rounded-lg border border-border bg-secondary/20 text-sm text-muted-foreground">
            Waiting for first trade...
          </div>
        )}
        {isLoading && (
          <div className="absolute inset-0 flex items-center justify-center rounded-lg bg-card/60 text-sm text-muted-foreground">
            <span className="animate-pulse">Loading...</span>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="mt-3 flex flex-col gap-2 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
        <span>Volume SMA (20)</span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <a
            href="https://www.tradingview.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground/80 transition-colors hover:text-foreground"
          >
            Charts by TradingView
          </a>
          <span className="font-mono text-emerald-500">
            {volumeSma > 0 ? volumeSma.toFixed(4) : '--'} MON
          </span>
        </div>
      </div>
    </div>
  )
}
