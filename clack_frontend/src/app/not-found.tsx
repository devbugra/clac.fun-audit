import Link from 'next/link'
import { Header } from '@/components/header'

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col bg-background">
      <Header />
      <main className="flex flex-1 flex-col items-center justify-center gap-4 px-4 text-center">
        <p className="font-mono text-6xl font-black text-muted-foreground/20">404</p>
        <p className="text-xl font-semibold text-foreground">Page not found</p>
        <p className="max-w-sm text-sm text-muted-foreground">
          This page doesn&apos;t exist or the token link may be outdated.
        </p>
        <Link
          href="/"
          className="mt-2 rounded-xl border border-border bg-secondary px-5 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-secondary/70"
        >
          ← Back to home
        </Link>
      </main>
    </div>
  )
}
