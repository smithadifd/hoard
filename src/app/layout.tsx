import type { Metadata, Viewport } from 'next';
import { fontClasses } from '@/lib/fonts';
import './globals.css';
import { PwaProvider } from '@/components/layout/PwaProvider';
import { DemoBanner } from '@/components/layout/DemoBanner';
import { TestModeBanner } from '@/components/layout/TestModeBanner';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Hoard - Game Deal Tracker & Backlog Manager',
  description: 'Track game deals, manage your backlog, and find your next game to play.',
  manifest: '/manifest.json',
  icons: {
    icon: '/favicon.ico',
    apple: '/apple-touch-icon.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Hoard',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#131313',
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className={fontClasses}>
        <DemoBanner />
        <TestModeBanner />
        <PwaProvider>
          {children}
        </PwaProvider>
      </body>
    </html>
  );
}
