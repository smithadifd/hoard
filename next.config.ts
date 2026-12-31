import type { NextConfig } from 'next';
import { withSerwist } from '@serwist/turbopack';
import pkg from './package.json' with { type: 'json' };
import { execFileSync } from 'node:child_process';
import { isTestMode, requireTestContext } from './scripts/test-mode-policy.mjs';

const testMode = isTestMode();
if (testMode) requireTestContext();
const commit = testMode ? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : '';

const nextConfig: NextConfig = {
  output: 'standalone',
  distDir: testMode ? '.next-test-mode' : '.next',
  typescript: { tsconfigPath: testMode ? 'tsconfig.test-mode.json' : 'tsconfig.json' },
  env: {
    NEXT_PUBLIC_APP_VERSION: pkg.version,
    HOARD_BUILD_TEST_MODE: String(testMode),
    NEXT_PUBLIC_HOARD_TEST_MODE: String(testMode),
    NEXT_PUBLIC_HOARD_TEST_COMMIT: commit,
  },
  turbopack: {
    root: '.',
    resolveAlias: testMode ? { '@/lib/fonts': './src/lib/fonts-offline.ts' } : {},
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-DNS-Prefetch-Control', value: testMode ? 'off' : 'on' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          // CSP is set per-request in proxy.ts with a nonce for inline scripts
        ],
      },
    ];
  },
  images: {
    remotePatterns: testMode ? [] : [
      {
        protocol: 'https',
        hostname: 'cdn.akamai.steamstatic.com',
        pathname: '/steam/apps/**',
      },
      {
        protocol: 'https',
        hostname: 'shared.akamai.steamstatic.com',
        pathname: '/store_item_assets/**',
      },
      {
        protocol: 'https',
        hostname: 'steamcdn-a.akamaihd.net',
        pathname: '/**',
      },
    ],
  },
  serverExternalPackages: ['better-sqlite3'],
};

export default testMode ? nextConfig : withSerwist(nextConfig);
