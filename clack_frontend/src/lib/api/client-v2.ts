import { io } from 'socket.io-client'
import type { BackendTokenV2, BackendTradeV2, BackendHolderV2, BackendLotteryWinV2, BackendClaimV2, BackendRecentTradeV2 } from './types-v2'
import { publicEnv } from '@/lib/env'

const BACKEND_URL = publicEnv.NEXT_PUBLIC_BACKEND_URL

export interface V2Stats {
  liveCount: number
  totalTrades: number
  totalVolume: string
  clacdCount: number
}

export interface V2PortfolioHolding {
  tokenAddress: string
  tokenName: string
  tokenSymbol: string
  imageURI: string
  balance: string
  currentPrice: string
  valueMon: string
  deathFinalized: boolean
  createdAt: number
  duration: number
  claimableMon: string
}

export type V2CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d'

// Server-aggregated OHLC bucket. Prices/supplies are wei strings.
export interface V2Candle {
  bucketStart: number
  priceOpen: string
  priceHigh: string
  priceLow: string
  priceClose: string
  supplyOpen: string
  supplyHigh: string
  supplyLow: string
  supplyClose: string
  volumeMon: string
  tradeCount: number
}

export interface V2CandleResponse {
  tokenAddress: string
  interval: V2CandleInterval
  count: number
  candles: V2Candle[]
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(`${BACKEND_URL}${path}`, {
    next: { revalidate: 5 },
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const err = new Error(`V2 API ${response.status} for ${path}${body ? ` — ${body.slice(0, 200)}` : ''}`)
    console.error('[apiClientV2]', err.message)
    throw err
  }
  return response.json() as Promise<T>
}

async function fetchJsonOrNull<T>(path: string): Promise<T | null> {
  const response = await fetch(`${BACKEND_URL}${path}`, {
    next: { revalidate: 5 },
  })
  if (response.status === 404) return null
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    const err = new Error(`V2 API ${response.status} for ${path}${body ? ` — ${body.slice(0, 200)}` : ''}`)
    console.error('[apiClientV2]', err.message)
    throw err
  }
  return response.json() as Promise<T>
}

export const apiClientV2 = {
  getTokens: (filter?: 'live' | 'dying' | 'dead' | 'new' | 'hot', limit = 50) => {
    const params = new URLSearchParams()
    if (filter) params.set('filter', filter)
    params.set('limit', String(limit))
    return fetchJson<BackendTokenV2[]>(`/api/v2/tokens?${params}`)
  },

  getToken: (addressOrSlug: string) =>
    fetchJsonOrNull<BackendTokenV2>(`/api/v2/tokens/${addressOrSlug}`),

  getTrades: (address: string, limit = 50) =>
    fetchJson<BackendTradeV2[]>(`/api/v2/tokens/${address}/trades?limit=${limit}`),

  getChartTrades: (address: string) =>
    fetchJson<BackendTradeV2[]>(`/api/v2/tokens/${address}/trades?limit=2000`),

  getCandles: (address: string, interval: V2CandleInterval = '1m', limit = 300, endTime?: number) => {
    const params = new URLSearchParams({ interval, limit: String(limit) })
    if (endTime !== undefined) params.set('endTime', String(endTime))
    return fetchJson<V2CandleResponse>(`/api/v2/candles/${address}?${params}`)
  },

  getHolders: (address: string) =>
    fetchJson<BackendHolderV2[]>(`/api/v2/tokens/${address}/holders`),

  getLottery: (address: string) =>
    fetchJson<BackendLotteryWinV2[]>(`/api/v2/tokens/${address}/lottery`),

  getClaims: (address: string) =>
    fetchJson<BackendClaimV2[]>(`/api/v2/tokens/${address}/claims`),

  getRecentTrades: (limit = 20) =>
    fetchJson<BackendRecentTradeV2[]>(`/api/v2/trades/recent?limit=${limit}`),

  getLeaderboard: (limit = 50) =>
    fetchJson<BackendTokenV2[]>(`/api/v2/leaderboard?limit=${limit}`),

  getPortfolio: (address: string) =>
    fetchJson<V2PortfolioHolding[]>(`/api/v2/portfolio/${address}`),

  getStats: () => fetchJson<V2Stats>(`/api/v2/stats`),

  updateTokenSocials: (
    address: string,
    data: { website?: string; twitter?: string; telegram?: string; description?: string },
  ) =>
    fetch(`${BACKEND_URL}/api/v2/tokens/${address}/socials`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }),
}

export function createSocketClientV2() {
  return io(`${BACKEND_URL}/ws-v2`, {
    transports: ['polling', 'websocket'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionAttempts: 10,
  })
}
