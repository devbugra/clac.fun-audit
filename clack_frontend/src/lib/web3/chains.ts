import { defineChain } from 'viem'
import { publicEnv } from '@/lib/env'

export const monadTestnet = defineChain({
  id: 10143,
  name: 'Monad Testnet',
  nativeCurrency: {
    name: 'Monad',
    symbol: 'MON',
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [publicEnv.NEXT_PUBLIC_MONAD_RPC],
      webSocket: [publicEnv.NEXT_PUBLIC_MONAD_WS],
    },
    public: {
      http: [publicEnv.NEXT_PUBLIC_MONAD_RPC],
      webSocket: [publicEnv.NEXT_PUBLIC_MONAD_WS],
    },
  },
  blockExplorers: {
    default: { name: 'MonadExplorer', url: 'https://testnet.monadexplorer.com' },
  },
  testnet: true,
})

export const monadMainnet = defineChain({
  id: 143,
  name: 'Monad',
  nativeCurrency: {
    name: 'Monad',
    symbol: 'MON',
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [publicEnv.NEXT_PUBLIC_MONAD_RPC],
      webSocket: [publicEnv.NEXT_PUBLIC_MONAD_WS],
    },
    public: {
      http: [publicEnv.NEXT_PUBLIC_MONAD_RPC],
      webSocket: [publicEnv.NEXT_PUBLIC_MONAD_WS],
    },
  },
  blockExplorers: {
    default: { name: 'MonadExplorer', url: 'https://monadexplorer.com' },
  },
  testnet: false,
})

const isMainnet = process.env.NEXT_PUBLIC_NETWORK === 'mainnet'
export const activeChain = isMainnet ? monadMainnet : monadTestnet

const explorerBase = activeChain.blockExplorers.default.url

export function explorerTxUrl(hash: string)     { return `${explorerBase}/tx/${hash}` }
export function explorerAddressUrl(addr: string) { return `${explorerBase}/address/${addr}` }
