import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

// GitHub Pages serves the app from /<repo-name>/. The deploy workflow passes the
// real path in, so a fork or a renamed repository keeps working unchanged.
const base = process.env.BASE_PATH ?? '/m-chat/';

export default defineConfig({
  base,
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      manifestFilename: 'manifest.json',
      includeAssets: ['icon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'M Chat',
        short_name: 'M Chat',
        description: 'Chat and mail that keep working without internet.',
        id: base,
        start_url: base,
        scope: base,
        display: 'standalone',
        background_color: '#14304a',
        theme_color: '#14304a',
        categories: ['communication', 'productivity'],
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icon-maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: 'icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Every built file is precached, including lazily loaded chunks, so one
        // visit is enough for the app to open in Airplane Mode.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,json}'],
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
        clientsClaim: true,
        skipWaiting: true,
        runtimeCaching: [
          {
            urlPattern: ({ request, sameOrigin }) =>
              sameOrigin && ['style', 'script', 'font', 'image'].includes(request.destination),
            handler: 'CacheFirst',
            options: { cacheName: 'mchat-assets', expiration: { maxEntries: 80 } },
          },
        ],
      },
    }),
  ],
  test: { include: ['tests/*.test.ts'], environment: 'node' },
} as Parameters<typeof defineConfig>[0]);
