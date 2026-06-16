import type { Metadata } from 'next'
import Link from 'next/link'
import { Header } from '@/components/header'
import { TokenDetailV2 } from '@/components/v2/token-detail-v2'

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL ?? ''
const SITE_URL    = process.env.NEXT_PUBLIC_SITE_URL ?? 'https://clac.fun'

interface BackendTokenMeta {
  name: string
  symbol: string
  imageURI: string
  currentPrice: string
  marketCap: number
}

async function fetchTokenMeta(id: string): Promise<BackendTokenMeta | null> {
  try {
    const res = await fetch(`${BACKEND_URL}/api/v2/tokens/${id}`, {
      next: { revalidate: 60 },
    })
    if (!res.ok) return null
    return res.json() as Promise<BackendTokenMeta>
  } catch {
    return null
  }
}

export async function generateMetadata(
  { params }: { params: Promise<{ id: string }> }
): Promise<Metadata> {
  const { id } = await params
  const token = await fetchTokenMeta(id)

  if (!token) {
    return {
      title: 'Token | Clac.fun',
      description: 'Timed memecoin on Monad — snap to launch, race the death clock.',
    }
  }

  const price = Number(token.currentPrice) / 1e18
  const mcap  = token.marketCap ?? 0
  const title = `$${token.symbol} — ${token.name} | Clac.fun`
  const description = `Price: ${price.toExponential(2)} MON · MCap: $${mcap.toFixed(2)} · Trade before the death clock hits 0!`
  const image = token.imageURI?.startsWith('http') ? token.imageURI : undefined

  return {
    title,
    description,
    openGraph: {
      title,
      description,
      url: `${SITE_URL}/token/${id}`,
      siteName: 'Clac.fun',
      ...(image ? { images: [{ url: image, width: 400, height: 400, alt: token.name }] } : {}),
      type: 'website',
    },
    twitter: {
      card: image ? 'summary_large_image' : 'summary',
      title,
      description,
      ...(image ? { images: [image] } : {}),
    },
  }
}

export default async function TokenDetailPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params

  if (/^0x[a-fA-F0-9]{40}$/.test(id) || /^v2-[0-9a-f]{12}$/i.test(id)) {
    return <TokenDetailV2 idOrSlug={id} />
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <Header />
      <main className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
        <p className="text-xl font-semibold text-foreground">Token not found</p>
        <p className="max-w-md text-sm text-muted-foreground">
          This link may be outdated or belong to an older version.
        </p>
        <Link href="/" className="mt-3 rounded-xl border border-border bg-secondary px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-secondary/70">
          ← Back to home
        </Link>
      </main>
    </div>
  )
}
