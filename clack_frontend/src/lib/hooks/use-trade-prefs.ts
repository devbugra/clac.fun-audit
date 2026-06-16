'use client'

import { useCallback, useEffect, useState } from 'react'

const STORAGE_KEY = 'clac_trade_prefs_v1'

export interface TradePrefs {
  /** Buy quick-amount presets in MON, exactly 4 values. */
  buyPresets: number[]
  /** Default slippage tolerance in percent (e.g. 1 = 1%). */
  defaultSlippage: number
}

export const DEFAULT_TRADE_PREFS: TradePrefs = {
  buyPresets: [0.5, 1, 5, 10],
  defaultSlippage: 1,
}

const PRESET_COUNT = 4

function sanitize(input: unknown): TradePrefs {
  if (!input || typeof input !== 'object') return DEFAULT_TRADE_PREFS
  const raw = input as Partial<TradePrefs>

  const presets = Array.isArray(raw.buyPresets)
    ? raw.buyPresets
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0)
    : []
  // Pad/truncate to exactly PRESET_COUNT entries.
  const buyPresets =
    presets.length >= PRESET_COUNT
      ? presets.slice(0, PRESET_COUNT)
      : [
          ...presets,
          ...DEFAULT_TRADE_PREFS.buyPresets.slice(presets.length),
        ]

  const slip = Number(raw.defaultSlippage)
  const defaultSlippage =
    Number.isFinite(slip) && slip > 0 && slip <= 50
      ? slip
      : DEFAULT_TRADE_PREFS.defaultSlippage

  return { buyPresets, defaultSlippage }
}

/**
 * Persisted user preferences for the trade panel.
 *
 * SSR-safe: first render returns defaults (no localStorage access on server);
 * a follow-up effect rehydrates from storage on mount. Writes propagate
 * across mounted instances via the `storage` event so multiple open token
 * pages stay in sync.
 */
export function useTradePrefs() {
  const [prefs, setPrefs] = useState<TradePrefs>(DEFAULT_TRADE_PREFS)
  const [hydrated, setHydrated] = useState(false)

  // Initial hydrate from localStorage on mount.
  useEffect(() => {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY)
      if (raw) setPrefs(sanitize(JSON.parse(raw)))
    } catch {
      // Storage disabled / quota / parse error — fall back to defaults silently.
    }
    setHydrated(true)
  }, [])

  // Cross-tab sync.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return
      if (!e.newValue) {
        setPrefs(DEFAULT_TRADE_PREFS)
        return
      }
      try { setPrefs(sanitize(JSON.parse(e.newValue))) } catch { /* ignore */ }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const update = useCallback((next: Partial<TradePrefs>) => {
    setPrefs((prev) => {
      const merged = sanitize({ ...prev, ...next })
      try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged)) } catch { /* ignore */ }
      return merged
    })
  }, [])

  const reset = useCallback(() => {
    try { window.localStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
    setPrefs(DEFAULT_TRADE_PREFS)
  }, [])

  return { prefs, update, reset, hydrated }
}
