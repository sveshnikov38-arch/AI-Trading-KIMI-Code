import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  return {
    plugins: [react(), tailwindcss()],
    define: {
    },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'clsx',
        'tailwind-merge',
        'lucide-react',
        'lightweight-charts',
        'recharts',
        'date-fns',
      ],
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            const modulePath = id.replace(/\\/g, '/');
            if (/\/node_modules\/(react|react-dom|scheduler)\//.test(modulePath)) {
              return 'vendor-react';
            }
            if (
              /\/node_modules\/(recharts|victory-vendor|@reduxjs|react-redux|redux|reselect|immer|es-toolkit|decimal\.js-light|eventemitter3|tiny-invariant|use-sync-external-store)\//.test(modulePath) ||
              /\/node_modules\/d3-[^/]+\//.test(modulePath)
            ) {
              return 'vendor-recharts';
            }
            if (/\/node_modules\/(lightweight-charts|fancy-canvas)\//.test(modulePath)) {
              return 'vendor-lightweight-charts';
            }
            if (modulePath.includes('/node_modules/lucide-react/')) {
              return 'vendor-icons';
            }
            if (modulePath.endsWith('/src/components/TradingTerminal.tsx')) {
              return 'terminal-core';
            }
          }
        }
      }
    },
    server: {
      hmr: false,
      allowedHosts: env.VITE_ALLOWED_HOSTS
        ? env.VITE_ALLOWED_HOSTS.split(',').map(host => host.trim()).filter(Boolean)
        : [],
      watch: {
        ignored: [
          '**/data/**',
          '**/server/**',
          '**/*.json',
          '**/*.log',
          '**/*.tmp*',
          '**/node_modules/**',
          '**/.git/**',
        ],
      },
    },
  };
});
