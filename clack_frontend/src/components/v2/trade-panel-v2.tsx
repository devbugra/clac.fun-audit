'use client'

import { useEffect, useMemo, useState, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Wallet, Settings, X, Loader2, CheckCircle2,
  AlertTriangle, TrendingUp, TrendingDown,
} from 'lucide-react'
import {
  useAccount,
  useBalance,
  useChainId,
  usePublicClient,
  useSwitchChain,
  useReadContract,
  useWriteContract,
} from 'wagmi'
import { useConnectModal } from '@rainbow-me/rainbowkit'
import { formatEther, parseEther } from 'viem'
import { CLAC_TOKEN_V2_ABI, CLAC_FACTORY_V2_ABI, CLAC_FACTORY_V2_ADDRESS } from '@/lib/web3/contracts-v2'
import { activeChain, explorerTxUrl } from '@/lib/web3/chains'
import { formatMonAmount, formatTokenPrice, formatAbbreviatedTokenAmount } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useTradePrefs } from '@/lib/hooks/use-trade-prefs'
import { toast } from 'sonner'

// Price = K * sqrt(supply) / 1e18
// K_human = k_raw / 1e18
// Cost from supply S to buy T: K_human * 2/3 * [(S+T)^1.5 - S^1.5]
// Inverse: given cost & S → T
function estimateBuyTokens(inputMON: number, currentPrice: number, virtualSupply: number): number {
  if (inputMON <= 0) return 0
  const netMON = inputMON * 0.985
  // When supply=0 the price is 0 and K is indeterminate — skip estimate, tx uses minTokens=0
  if (currentPrice <= 0 || virtualSupply <= 0) return -1
  const K = currentPrice / Math.sqrt(virtualSupply)
  const inner = Math.pow(virtualSupply, 1.5) + (netMON * 3) / (2 * K)
  return Math.max(0, Math.pow(inner, 2 / 3) - virtualSupply)
}

const SLIPPAGE_PRESETS = [0.5, 1, 2, 5]
const V2_MAX_HOLDING_TOKENS = 100_000_000

interface TradePanelV2Props {
  tokenAddress: `0x${string}`
  tokenSymbol: string
  currentPrice: number
  virtualSupply: number
  isInLastHour?: boolean
  isDead?: boolean
  createdAtSeconds?: number
  onTradeSuccess?: () => void
}

export function TradePanelV2({
  tokenAddress,
  tokenSymbol,
  currentPrice,
  virtualSupply,
  isInLastHour = false,
  isDead = false,
  createdAtSeconds,
  onTradeSuccess,
}: TradePanelV2Props) {
  const [activeTab, setActiveTab] = useState<'buy' | 'sell'>('buy')
  const [amount, setAmount] = useState('')
  const [sellQuoteRaw, setSellQuoteRaw] = useState<bigint | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [txError, setTxError] = useState<string | null>(null)
  const [txSuccess, setTxSuccess] = useState(false)
  const [walletTokenBalance, setWalletTokenBalance] = useState(0)
  const { prefs, update: updatePrefs, reset: resetPrefs } = useTradePrefs()
  const [slippage, setSlippage] = useState<number>(prefs.defaultSlippage)
  const [customSlippage, setCustomSlippage] = useState('')
  const [showSlippagePanel, setShowSlippagePanel] = useState(false)
  const [awaitingConfirm, setAwaitingConfirm] = useState(false)
  const [confirmedHash, setConfirmedHash] = useState<`0x${string}` | null>(null)
  const slippagePanelRef = useRef<HTMLDivElement>(null)
  // Draft values for the editable preset inputs (string for typing freedom).
  const [presetDrafts, setPresetDrafts] = useState<string[]>([])
  // Sync slippage state with stored default on hydrate / when user resets prefs.
  useEffect(() => { setSlippage(prefs.defaultSlippage); setCustomSlippage('') }, [prefs.defaultSlippage])
  useEffect(() => { setPresetDrafts(prefs.buyPresets.map((v) => String(v))) }, [prefs.buyPresets])

  const { address, isConnected } = useAccount()
  const chainId = useChainId()
  const { switchChain } = useSwitchChain()
  const { openConnectModal } = useConnectModal()
  const publicClient = usePublicClient()
  const { data: hash, isPending, writeContractAsync } = useWriteContract()
  const { data: balanceData } = useBalance({ address, query: { refetchInterval: 30_000 } })

  const walletMonBalance = Number(balanceData?.formatted || 0)
  const isWrongChain = isConnected && chainId !== activeChain.id
  const remainingCapacity = Math.max(V2_MAX_HOLDING_TOKENS - walletTokenBalance, 0)
  const atWhaleLimit = walletTokenBalance >= V2_MAX_HOLDING_TOKENS
  const effectiveSlippage = customSlippage ? parseFloat(customSlippage) : slippage
  const isBusy = isPending || awaitingConfirm

  // Anti-sniper: first 30s after creation buys are limited
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 5_000)
    return () => clearInterval(id)
  }, [])
  const isInAntiSniper = createdAtSeconds !== undefined && nowSec - createdAtSeconds < 30
  const antiSniperSecsLeft = createdAtSeconds ? Math.max(0, 30 - (nowSec - createdAtSeconds)) : 0

  const LS_KEY = `clac_pending_tx_${tokenAddress}`

  const parsedAmount = useMemo(() => {
    const normalized = amount.trim()
    if (!normalized) return null
    try { return parseEther(normalized) } catch { return null }
  }, [amount])

  // -1 means supply=0, estimate unavailable (tx will still work with minTokens=0)
  const estimatedBuyTokens = useMemo(() => {
    if (activeTab !== 'buy' || !amount) return 0
    const mon = parseFloat(amount)
    if (!Number.isFinite(mon) || mon <= 0) return 0
    return estimateBuyTokens(mon, currentPrice, virtualSupply)
  }, [amount, activeTab, currentPrice, virtualSupply])

  const priceImpact = useMemo(() => {
    if (activeTab === 'buy') {
      if (estimatedBuyTokens <= 0 || virtualSupply <= 0) return 0
      return (Math.sqrt((virtualSupply + estimatedBuyTokens) / virtualSupply) - 1) * 100
    }
    const tokenAmt = parseFloat(amount)
    if (!Number.isFinite(tokenAmt) || tokenAmt <= 0 || virtualSupply <= 0) return 0
    const newSupply = virtualSupply - tokenAmt
    if (newSupply <= 0) return 99
    return (1 - Math.sqrt(newSupply / virtualSupply)) * 100
  }, [activeTab, estimatedBuyTokens, amount, virtualSupply])

  const isZeroSupply = estimatedBuyTokens === -1
  const wouldExceedWhaleLimit =
    activeTab === 'buy' && !atWhaleLimit && remainingCapacity > 0 && estimatedBuyTokens > 0 && estimatedBuyTokens > remainingCapacity

  // On-chain balance read
  const { data: balanceOnChain } = useReadContract({
    address: tokenAddress,
    abi: CLAC_TOKEN_V2_ABI,
    functionName: 'balances',
    args: [address ?? '0x0000000000000000000000000000000000000000'],
    query: { enabled: isConnected && Boolean(address) && !isDead },
  })

  useEffect(() => {
    if (balanceOnChain !== undefined) {
      setWalletTokenBalance(Number(formatEther(balanceOnChain as bigint)))
    }
  }, [balanceOnChain, confirmedHash])

  // Emergency pause: while the factory is paused, buys revert on-chain. Read it so
  // we can block the buy CTA up front instead of letting users burn gas on a revert.
  // Sells and other exits are never paused, so this only gates the buy path.
  const { data: factoryPaused } = useReadContract({
    address: CLAC_FACTORY_V2_ADDRESS,
    abi: CLAC_FACTORY_V2_ABI,
    functionName: 'paused',
    query: { enabled: !isDead, refetchInterval: 30_000 },
  })
  const buyPaused = Boolean(factoryPaused) && activeTab === 'buy'

  useEffect(() => {
    setAmount('')
    setSellQuoteRaw(null)
    setErrorText(null)
    setTxError(null)
  }, [activeTab])

  // Sell quote — debounced 500ms to avoid RPC spam on every keystroke
  useEffect(() => {
    if (!parsedAmount || !publicClient || isDead || activeTab !== 'sell') {
      setSellQuoteRaw(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      publicClient
        .readContract({
          address: tokenAddress,
          abi: CLAC_TOKEN_V2_ABI,
          functionName: 'getSellQuote',
          args: [parsedAmount],
        })
        .then((r) => { if (!cancelled) setSellQuoteRaw(r as bigint) })
        .catch(() => { if (!cancelled) setSellQuoteRaw(null) })
    }, 500)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [activeTab, parsedAmount, publicClient, tokenAddress, isDead])

  // Persist pending hash so page refresh doesn't lose it
  useEffect(() => {
    if (hash) localStorage.setItem(LS_KEY, hash)
  }, [hash, LS_KEY])

  // On mount: resume polling for any pending tx from a previous session
  useEffect(() => {
    const saved = localStorage.getItem(LS_KEY) as `0x${string}` | null
    if (!saved || !publicClient) return
    setAwaitingConfirm(true)
    let stopped = false
    let attempts = 0
    const poll = async () => {
      while (!stopped && attempts < 30) {
        await new Promise((r) => setTimeout(r, 3_000))
        if (stopped) break
        attempts++
        try {
          const receipt = await publicClient.getTransactionReceipt({ hash: saved })
          if (!receipt) continue
          stopped = true
          setAwaitingConfirm(false)
          localStorage.removeItem(LS_KEY)
          if (receipt.status !== 'reverted') {
            setConfirmedHash(saved)
            onTradeSuccess?.()
            toast.success('Trade confirmed!', {
              action: { label: 'Explorer', onClick: () => window.open(`${explorerTxUrl(saved)}`, '_blank') },
            })
          }
          return
        } catch { /* keep polling */ }
      }
      if (!stopped) { setAwaitingConfirm(false); localStorage.removeItem(LS_KEY) }
    }
    poll()
    return () => { stopped = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicClient])

  // Receipt polling
  useEffect(() => {
    if (!hash || !publicClient) return
    setAwaitingConfirm(true)
    let stopped = false
    let attempts = 0
    const poll = async () => {
      while (!stopped && attempts < 60) {
        await new Promise((r) => setTimeout(r, 2_000))
        if (stopped) break
        attempts++
        try {
          const receipt = await publicClient.getTransactionReceipt({ hash })
          if (!receipt) continue
          stopped = true
          setAwaitingConfirm(false)
          localStorage.removeItem(LS_KEY)
          if (receipt.status === 'reverted') {
            try {
              const tx = await publicClient.getTransaction({ hash })
              await publicClient.call({ to: tx.to ?? undefined, data: tx.input, value: tx.value, account: tx.from })
              setTxError('Transaction reverted. Please try again.')
            } catch (e) { setTxError(parseTxError(e)) }
          } else {
            setConfirmedHash(hash)
            setTxSuccess(true)
            setTimeout(() => setTxSuccess(false), 3000)
            setAmount('')
            onTradeSuccess?.()
            toast.success(`${activeTab === 'buy' ? 'Buy' : 'Sell'} confirmed!`, {
              action: { label: 'Explorer', onClick: () => window.open(`${explorerTxUrl(hash)}`, '_blank') },
            })
          }
          return
        } catch { /* keep polling */ }
      }
      if (!stopped) { setAwaitingConfirm(false); localStorage.removeItem(LS_KEY); setTxError('Could not confirm. Check explorer.') }
    }
    poll()
    return () => { stopped = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hash])

  useEffect(() => {
    if (!txError) return
    const t = setTimeout(() => setTxError(null), 5000)
    return () => clearTimeout(t)
  }, [txError])

  useEffect(() => {
    const handler = (e: MouseEvent | TouchEvent) => {
      if (slippagePanelRef.current && !slippagePanelRef.current.contains(e.target as Node)) {
        setShowSlippagePanel(false)
      }
    }
    if (showSlippagePanel) {
      document.addEventListener('mousedown', handler)
      document.addEventListener('touchstart', handler)
    }
    return () => {
      document.removeEventListener('mousedown', handler)
      document.removeEventListener('touchstart', handler)
    }
  }, [showSlippagePanel])

  const parseTxError = (error: unknown): string => {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('[trade-panel-v2] tx error', { tokenAddress, activeTab, amount, msg })
    if (/user rejected|user denied|rejected the request/i.test(msg)) return 'Transaction rejected.'
    if (/insufficient funds/i.test(msg)) return 'Insufficient MON balance.'
    if (/Min buy/i.test(msg)) return 'Minimum buy is 0.01 MON.'
    if (/cooldown/i.test(msg)) return 'Buy cooldown active. Wait ~2 blocks before buying again.'
    if (/Max holding/i.test(msg)) return 'Whale limit: max 10% of supply per wallet.'
    if (/Max holders reached/i.test(msg)) return 'Token reached max holders (2000).'
    if (/Death pending|Token expired/i.test(msg)) return 'Token is no longer tradeable.'
    if (/Anti-sniper/i.test(msg)) return 'Anti-sniper limit (first 30s): reduce your buy amount.'
    if (/Slippage exceeded/i.test(msg)) return 'Price moved too much. Increase slippage or try again.'
    if (/Max supply reached/i.test(msg)) return 'Token supply cap reached.'
    if (/Zero tokens out/i.test(msg)) return 'Amount too small — increase MON input.'
    if (/insufficient.*balance|balance.*insufficient|Insufficient balance/i.test(msg)) return `Insufficient ${tokenSymbol} balance.`
    return `Transaction failed: ${msg.slice(0, 120)}`
  }

  const setSellByPercent = (pct: number) => {
    if (walletTokenBalance <= 0) { setAmount(''); return }
    const val = pct === 100 ? (walletTokenBalance * 98) / 100 : (walletTokenBalance * pct) / 100
    setAmount(val.toFixed(6))
  }

  const setBuyQuick = (val: string) => {
    if (val === 'max') {
      const gasReserve = 0.01
      const maxSpendable = Math.max(walletMonBalance - gasReserve, 0)
      const maxByWhale = remainingCapacity > 0 && currentPrice > 0
        ? remainingCapacity * currentPrice : maxSpendable
      const capped = Math.min(maxSpendable, maxByWhale)
      setAmount(capped > 0 ? capped.toFixed(6) : '')
    } else {
      setAmount(val)
    }
  }

  const executeTrade = async () => {
    if (isDead) return
    if (buyPaused) { setErrorText('Buying is paused platform-wide. Selling is still open.'); return }
    if (!isConnected) { openConnectModal?.(); return }
    if (isWrongChain) { switchChain({ chainId: activeChain.id }); return }
    if (!parsedAmount) { setErrorText('Please enter a valid amount.'); return }
    if (activeTab === 'buy') {
      const monIn = Number(formatEther(parsedAmount))
      if (monIn < 0.01) { setErrorText('Minimum buy is 0.01 MON.'); return }
      if (atWhaleLimit) { setErrorText('Whale limit reached. Max 10% of supply.'); return }
      if (wouldExceedWhaleLimit) {
        setErrorText(`Exceeds whale limit. Max ${remainingCapacity.toLocaleString('en-US', { maximumFractionDigits: 0 })} more ${tokenSymbol}.`)
        return
      }
    }
    if (activeTab === 'sell') {
      const n = Number(amount)
      if (!Number.isFinite(n) || n <= 0) { setErrorText(`Enter a valid ${tokenSymbol} amount.`); return }
      if (n > walletTokenBalance) { setErrorText(`Insufficient balance. Max: ${walletTokenBalance.toFixed(6)}`); return }
    }
    setErrorText(null)
    try {
      if (activeTab === 'buy') {
        const minTokens = estimatedBuyTokens > 0 && effectiveSlippage > 0
          ? parseEther((estimatedBuyTokens * (1 - effectiveSlippage / 100)).toFixed(18))
          : BigInt(0)  // supply=0 or no estimate → no slippage protection
        await writeContractAsync({
          address: tokenAddress,
          abi: CLAC_TOKEN_V2_ABI,
          functionName: 'buy',
          args: [minTokens],
          value: parsedAmount,
        })
      } else {
        const minMon = sellQuoteRaw && effectiveSlippage > 0
          ? (sellQuoteRaw * BigInt(Math.floor((1 - effectiveSlippage / 100) * 10000))) / BigInt(10000)
          : BigInt(0)
        await writeContractAsync({
          address: tokenAddress,
          abi: CLAC_TOKEN_V2_ABI,
          functionName: 'sell',
          args: [parsedAmount, minMon],
        })
      }
    } catch (e) {
      setTxError(parseTxError(e))
    }
  }

  const impactColor = priceImpact >= 5 ? 'text-red-500' : priceImpact >= 3 ? 'text-orange-500' : priceImpact >= 1 ? 'text-yellow-500' : 'text-muted-foreground'
  const sellQuoteMon = sellQuoteRaw !== null ? Number(formatEther(sellQuoteRaw)) : null
  const isSellDisabled = isDead

  return (
    <div className="relative rounded-xl border border-border bg-card overflow-hidden">
      {txSuccess && (
        <div className="pointer-events-none absolute inset-0 z-10 rounded-xl bg-emerald-500/10 ring-2 ring-inset ring-emerald-500/40 animate-pulse" />
      )}

      {/* Last hour info banner: lottery snapshot is frozen, new buys earn no lottery weight */}
      {isInLastHour && !isDead && (
        <div className="border-b border-orange-500/30 bg-orange-500/10 px-3 py-2 text-center text-[11px] font-semibold text-orange-400">
          ⏳ Last hour — lottery snapshot frozen. New buys earn no lottery weight.
        </div>
      )}

      <div className="p-3 space-y-2.5">
        {/* Tabs */}
        <div className="relative flex rounded-lg border border-border bg-secondary/40 p-1">
          <div
            className={cn(
              'absolute top-1 bottom-1 rounded-md transition-all duration-200 w-[calc(50%-4px)]',
              activeTab === 'buy' ? 'left-1 bg-emerald-500' : 'left-[calc(50%+3px)] bg-red-500',
            )}
          />
          <button
            onClick={() => setActiveTab('buy')}
            disabled={isDead}
            className={cn(
              'relative z-10 flex-1 py-2 text-center text-sm font-bold transition-colors duration-150',
              activeTab === 'buy' ? 'text-white' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            Buy
          </button>
          <button
            onClick={() => setActiveTab('sell')}
            disabled={isSellDisabled}
            className={cn(
              'relative z-10 flex-1 py-2 text-center text-sm font-bold transition-colors duration-150',
              activeTab === 'sell' ? 'text-white' : 'text-muted-foreground hover:text-foreground',
              isSellDisabled && 'opacity-50 cursor-not-allowed',
            )}
          >
            Sell
          </button>
        </div>

        {/* Balance + slippage */}
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-muted-foreground">
            {activeTab === 'buy' ? (
              <>Balance: <span className="font-mono text-foreground">{walletMonBalance.toLocaleString('en-US', { maximumFractionDigits: 4 })} MON</span></>
            ) : (
              <>Balance: <span className="font-mono text-foreground">{walletTokenBalance.toLocaleString('en-US', { maximumFractionDigits: 4 })} {tokenSymbol}</span></>
            )}
          </span>
          <div ref={slippagePanelRef} className="relative">
            <button
              type="button"
              onClick={() => setShowSlippagePanel(v => !v)}
              className={cn(
                'flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition-colors',
                showSlippagePanel ? 'bg-primary/20 text-primary' : 'text-muted-foreground hover:text-foreground hover:bg-secondary/60',
              )}
            >
              <Settings className="h-3 w-3" />
              {effectiveSlippage}% slip
            </button>
            {showSlippagePanel && (
              <div className="absolute right-0 top-full z-50 mt-1.5 w-64 rounded-xl border border-border bg-card p-3 shadow-2xl space-y-3">
                {/* Slippage */}
                <div>
                  <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">Slippage Tolerance</p>
                  <div className="mb-1.5 grid grid-cols-4 gap-1">
                    {SLIPPAGE_PRESETS.map((p) => (
                      <button
                        key={p}
                        onClick={() => { setSlippage(p); setCustomSlippage(''); updatePrefs({ defaultSlippage: p }) }}
                        className={cn(
                          'rounded-md py-1.5 text-[11px] font-semibold transition-colors',
                          slippage === p && !customSlippage ? 'bg-primary text-primary-foreground' : 'bg-secondary/50 text-foreground hover:bg-secondary',
                        )}
                      >
                        {p}%
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5 rounded-md border border-border bg-secondary/30 px-2 py-1.5">
                    <input
                      type="number"
                      placeholder="Custom"
                      value={customSlippage}
                      onChange={(e) => setCustomSlippage(e.target.value)}
                      className="w-full bg-transparent text-[11px] text-foreground placeholder:text-muted-foreground/50 focus:outline-none"
                    />
                    <span className="text-[11px] text-muted-foreground">%</span>
                  </div>
                  {effectiveSlippage > 5 && (
                    <p className="mt-1.5 text-[10px] text-orange-400">⚠ High slippage.</p>
                  )}
                </div>

                {/* Quick buy presets */}
                <div className="border-t border-border/60 pt-2.5">
                  <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">Quick Buy Amounts (MON)</p>
                  <div className="grid grid-cols-4 gap-1">
                    {presetDrafts.map((draft, i) => (
                      <input
                        key={i}
                        type="number"
                        min="0"
                        step="0.01"
                        value={draft}
                        onChange={(e) => {
                          const next = [...presetDrafts]
                          next[i] = e.target.value
                          setPresetDrafts(next)
                        }}
                        onBlur={() => {
                          const parsed = presetDrafts.map((d) => {
                            const n = Number(d)
                            return Number.isFinite(n) && n > 0 ? n : null
                          })
                          const finalPresets = parsed.map((p, idx) => p ?? prefs.buyPresets[idx])
                          updatePrefs({ buyPresets: finalPresets })
                        }}
                        className="rounded-md border border-border bg-secondary/30 px-1.5 py-1.5 text-center text-[11px] font-mono text-foreground focus:border-primary/50 focus:outline-none"
                      />
                    ))}
                  </div>
                </div>

                {/* Reset */}
                <button
                  onClick={() => { resetPrefs(); setShowSlippagePanel(false) }}
                  className="w-full rounded-md border border-border bg-secondary/30 py-1.5 text-[10px] font-semibold text-muted-foreground hover:bg-secondary hover:text-foreground transition-colors"
                >
                  Reset to defaults
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Amount input */}
        <div className="relative">
          <Input
            type="number"
            placeholder="0.00"
            value={amount}
            onChange={(e) => { setAmount(e.target.value); setErrorText(null) }}
            disabled={isDead}
            className="h-12 border-border bg-secondary/30 pr-20 font-mono text-xl placeholder:text-muted-foreground/40 focus-visible:ring-1 focus-visible:ring-primary/50"
          />
          <div className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1.5">
            {amount && (
              <button
                type="button"
                onClick={() => { setAmount(''); setErrorText(null) }}
                className="flex h-5 w-5 items-center justify-center rounded-full bg-secondary/80 text-muted-foreground transition-colors hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
            <span className="min-w-[28px] text-right text-xs font-bold text-muted-foreground">
              {activeTab === 'buy' ? 'MON' : tokenSymbol}
            </span>
          </div>
        </div>

        {/* Quick buttons */}
        {activeTab === 'buy' ? (
          <div className="grid grid-cols-5 gap-1.5">
            {prefs.buyPresets.map((val, i) => {
              const valStr = String(val)
              const gasReserve = 0.01
              const insufficient = walletMonBalance > 0 && val > walletMonBalance - gasReserve
              const estTokens = estimateBuyTokens(val, currentPrice, virtualSupply)
              return (
                <button
                  key={i}
                  onClick={() => setBuyQuick(valStr)}
                  disabled={isDead || insufficient}
                  title={insufficient ? `Insufficient balance (need ${val} MON)` : undefined}
                  className={cn(
                    'flex flex-col items-center justify-center rounded-md border px-1 py-1.5 text-[10px] font-semibold leading-tight transition-all active:scale-95',
                    amount === valStr
                      ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-400'
                      : 'border-border bg-secondary/30 text-foreground hover:bg-secondary/60',
                    insufficient && 'opacity-40 cursor-not-allowed',
                  )}
                >
                  <span>{val} MON</span>
                  {!insufficient && estTokens > 0 && (
                    <span className="mt-0.5 font-mono text-[9px] text-muted-foreground/70">
                      ~{formatAbbreviatedTokenAmount(estTokens)}
                    </span>
                  )}
                </button>
              )
            })}
            <button
              onClick={() => setBuyQuick('max')}
              disabled={isDead || walletMonBalance <= 0.01}
              className={cn(
                'flex flex-col items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/10 px-1 py-1.5 text-[10px] font-semibold leading-tight text-emerald-400 transition-all active:scale-95 hover:bg-emerald-500/20',
                walletMonBalance <= 0.01 && 'opacity-40 cursor-not-allowed',
              )}
            >
              <span>Max</span>
              {walletMonBalance > 0.01 && (
                <span className="mt-0.5 font-mono text-[9px] text-emerald-400/60">
                  {(walletMonBalance - 0.01).toFixed(2)}
                </span>
              )}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-4 gap-1.5">
            {[25, 50, 75, 100].map((pct) => {
              const tokenAmt = walletTokenBalance > 0
                ? (pct === 100 ? walletTokenBalance * 0.98 : (walletTokenBalance * pct) / 100)
                : 0
              const isMax = pct === 100
              return (
                <button
                  key={pct}
                  onClick={() => setSellByPercent(pct)}
                  disabled={isSellDisabled || walletTokenBalance <= 0}
                  className={cn(
                    'flex flex-col items-center justify-center rounded-md border py-1.5 text-[10px] font-semibold leading-tight transition-all active:scale-95',
                    isMax
                      ? 'border-red-500/40 bg-red-500/10 text-red-400 hover:bg-red-500/20'
                      : 'border-border bg-secondary/30 text-foreground hover:bg-secondary/60',
                    (isSellDisabled || walletTokenBalance <= 0) && 'opacity-40 cursor-not-allowed',
                  )}
                >
                  <span>{isMax ? 'Max' : `${pct}%`}</span>
                  {tokenAmt > 0 && (
                    <span className={cn('mt-0.5 font-mono text-[9px]', isMax ? 'text-red-400/60' : 'text-muted-foreground/70')}>
                      ~{formatAbbreviatedTokenAmount(tokenAmt)}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {/* Summary */}
        <div className="rounded-lg border border-border/60 bg-secondary/20 px-3 py-2.5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-muted-foreground">You receive</span>
            <span className="font-mono font-semibold text-foreground">
              {activeTab === 'buy'
                ? isZeroSupply && amount
                  ? <span className="text-muted-foreground italic">calculated on-chain</span>
                  : estimatedBuyTokens > 0 ? `~${formatAbbreviatedTokenAmount(estimatedBuyTokens)} ${tokenSymbol}` : `– ${tokenSymbol}`
                : sellQuoteMon !== null ? `${formatTokenPrice(sellQuoteMon)} MON` : `– MON`}
            </span>
          </div>
          {((activeTab === 'buy' && estimatedBuyTokens > 0) || (activeTab === 'sell' && parsedAmount !== null)) && (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">Price impact</span>
              <span className={cn('font-mono font-semibold', impactColor)}>
                {priceImpact < 0.01 ? '< 0.01%' : `~${priceImpact.toFixed(2)}%`}
                {priceImpact >= 5 && ' ⚠'}
              </span>
            </div>
          )}
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-muted-foreground">Fee</span>
            <span className="font-mono text-muted-foreground/70">1.5% (protocol + creator)</span>
          </div>
        </div>

        {/* Warnings */}
        {isInAntiSniper && activeTab === 'buy' && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>
              Anti-sniper active ({antiSniperSecsLeft}s left) — buy amounts are limited for the first 30 seconds.
            </span>
          </div>
        )}
        {!atWhaleLimit && walletTokenBalance > 0 && activeTab === 'buy' && (
          <div className="flex items-center justify-between text-[10px] text-muted-foreground/60 px-0.5">
            <span>Whale limit</span>
            <span className="font-mono">
              {walletTokenBalance.toLocaleString('en-US', { maximumFractionDigits: 0 })} / 100M {tokenSymbol} ({((walletTokenBalance / V2_MAX_HOLDING_TOKENS) * 100).toFixed(1)}%)
            </span>
          </div>
        )}
        {atWhaleLimit && activeTab === 'buy' && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>Whale limit reached (max 100M {tokenSymbol} per wallet).</span>
          </div>
        )}
        {wouldExceedWhaleLimit && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-[11px] text-red-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>Exceeds whale limit. Max {remainingCapacity.toLocaleString('en-US', { maximumFractionDigits: 0 })} more {tokenSymbol}.</span>
          </div>
        )}
        {priceImpact >= 5 && amount && !wouldExceedWhaleLimit && !atWhaleLimit && (
          <div className="flex items-start gap-2 rounded-lg border border-orange-500/30 bg-orange-500/10 px-2.5 py-2 text-[11px] text-orange-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>High price impact ({priceImpact.toFixed(1)}%). Consider a smaller amount or increase slippage.</span>
          </div>
        )}
        {isZeroSupply && activeTab === 'buy' && amount && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>First buy — slippage protection unavailable (no on-chain estimate). MEV risk: keep amount small.</span>
          </div>
        )}

        {buyPaused && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-400">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span>Buying is paused platform-wide right now. Selling stays open — you can still exit your position.</span>
          </div>
        )}

        {/* CTA */}
        <Button
          disabled={isDead || isBusy || buyPaused}
          onClick={executeTrade}
          className={cn(
            'w-full gap-2 py-5 text-sm font-bold transition-all active:scale-[0.98]',
            txSuccess
              ? 'bg-emerald-500 text-white hover:bg-emerald-500'
              : activeTab === 'buy'
              ? 'bg-emerald-500 text-white hover:bg-emerald-600'
              : 'bg-red-500 text-white hover:bg-red-600',
          )}
        >
          {txSuccess ? (
            <><CheckCircle2 className="h-4 w-4" /> Trade Confirmed!</>
          ) : isBusy ? (
            <><Loader2 className="h-4 w-4 animate-spin" />{isPending ? 'Waiting for wallet…' : 'Confirming on-chain…'}</>
          ) : isDead ? (
            "💀 THIS TOKEN GOT CLAC'D"
          ) : !isConnected ? (
            <><Wallet className="h-4 w-4" />Connect Wallet</>
          ) : isWrongChain ? (
            `Switch to ${activeChain.name}`
          ) : buyPaused ? (
            '⏸ Buying paused'
          ) : activeTab === 'buy' ? (
            <><TrendingUp className="h-4 w-4" />Buy {tokenSymbol}</>
          ) : (
            <><TrendingDown className="h-4 w-4" />Sell {tokenSymbol}</>
          )}
        </Button>

        {hash && (
          <p className="truncate text-center text-[11px] text-muted-foreground">
            Tx:{' '}
            <a
              href={`https://testnet.monadexplorer.com/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-foreground"
            >
              {hash.slice(0, 10)}…{hash.slice(-6)}
            </a>
          </p>
        )}

        {(errorText || txError) && (
          <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs text-red-400">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{errorText || txError}</span>
          </div>
        )}
        {isWrongChain && !errorText && !txError && (
          <p className="text-center text-xs text-amber-400">Wrong network. Switch to {activeChain.name}.</p>
        )}
        {isDead && (
          <p className="text-center text-xs text-red-400">Trading is closed after death clock hits 0.</p>
        )}
      </div>
    </div>
  )
}
