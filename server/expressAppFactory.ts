import express from 'express';
import type { Express } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { authMiddleware } from './middleware/auth.ts';
import { createAuthRouter } from './routes/authRoutes.ts';
import { createRealTradeRouter, type RealTradeRouterContext } from './routes/realTradeRoutes.ts';
import { createMarketRouter, type MarketRouterContext } from './routes/marketRoutes.ts';
import { createStreamRouter, type StreamRouterContext } from './routes/streamRoutes.ts';
import { createAiRoutes, type AiRoutesContext } from './routes/aiRoutes.ts';
import { createPaperTradeRouter } from './routes/paperTradeRoutes.ts';
import { createKnowledgeRouter, type KnowledgeRouterContext } from './routes/knowledgeRoutes.ts';
import { createSettingsRouter, type SettingsRouterContext } from './routes/settingsRoutes.ts';
import { createSystemRouter, type SystemRouterContext } from './routes/systemRoutes.ts';
import { createDebugRouter, type DebugRouterContext } from './routes/debugRoutes.ts';
import { createTelemetryRouter, type TelemetryRouterContext } from './routes/telemetryRoutes.ts';
import { createTimeMachineRouter, type TimeMachineRouterContext } from './routes/timeMachineRoutes.ts';
import { httpObservabilityService } from './services/httpObservabilityService.ts';

export interface ExpressAppFactoryContexts {
  realTradeContext: RealTradeRouterContext;
  marketContext: MarketRouterContext;
  streamContext: StreamRouterContext;
  aiContext: AiRoutesContext;
  paperTradeContext: any;
  knowledgeContext: KnowledgeRouterContext;
  settingsContext: SettingsRouterContext;
  systemContext: SystemRouterContext;
  debugContext: DebugRouterContext;
  telemetryContext?: TelemetryRouterContext;
  timeMachineContext?: TimeMachineRouterContext;
}

function isBlockedAiStudioAssetPath(rawPath: string): boolean {
  let decoded = rawPath || '';
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep rawPath when malformed percent encoding
  }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/')).toLowerCase();
  return (
    normalized === '/assets/aistudio' ||
    normalized.startsWith('/assets/aistudio/') ||
    normalized === '/public/assets/aistudio' ||
    normalized.startsWith('/public/assets/aistudio/')
  );
}

export function createExpressApp(contexts: ExpressAppFactoryContexts): Express {
  const app = express();

  // P1 Security Guard: never serve uploaded attachment folder (public/assets/aistudio/*) as static assets
  app.use((req, res, next) => {
    if (isBlockedAiStudioAssetPath(req.path)) {
      return res.status(404).json({ success: false, error: 'Not found' });
    }
    next();
  });

  // Request correlation and privacy-safe runtime HTTP metrics.
  app.use(httpObservabilityService.middleware());

  // Basic Middlewares
  app.use(express.json());

  // Debug router guard: in production, all debug routes return 404 Not Found regardless of API key
  app.use('/api', (req, res, next) => {
    if (process.env.NODE_ENV === 'production' && (req.path.startsWith('/debug') || req.path === '/debug-ohlcv')) {
      return res.status(404).json({ success: false, error: `API endpoint not found: ${req.method} ${req.path}` });
    }
    next();
  });

  app.use(authMiddleware);

  // Fast health-check endpoint for root load-balancer / platform health checks
  app.get('/health', (req, res) => {
    res.json({ success: true, status: 'ok', timestamp: new Date().toISOString() });
  });

  // Mount API Routers
  app.use('/api/auth', createAuthRouter());
  app.use('/api', createRealTradeRouter(contexts.realTradeContext));
  app.use('/api', createMarketRouter(contexts.marketContext));
  app.use('/api', createStreamRouter(contexts.streamContext));
  app.use('/api', createAiRoutes(contexts.aiContext));
  app.use('/api', createPaperTradeRouter(contexts.paperTradeContext));
  app.use('/api', createKnowledgeRouter(contexts.knowledgeContext));
  app.use('/api', createSettingsRouter(contexts.settingsContext));
  app.use('/api', createSystemRouter(contexts.systemContext));
  app.use('/api', createTelemetryRouter(contexts.telemetryContext || {
    getGlobalSettings: () => (contexts.settingsContext ? contexts.settingsContext.getGlobalSettings() : {}),
    getVirtualTrades: () => (contexts.paperTradeContext ? contexts.paperTradeContext.getVirtualTrades() : [])
  }));
  if (contexts.timeMachineContext) {
    app.use('/api', createTimeMachineRouter(contexts.timeMachineContext));
  }
  if (process.env.NODE_ENV !== 'production') {
    app.use('/api', createDebugRouter(contexts.debugContext));
  }

  // Catch-all JSON 404 for any unmatched /api/* route to prevent Vite SPA HTML fallback
  app.all('/api/*', (req, res) => {
    res.status(404).json({ success: false, error: `API endpoint not found: ${req.method} ${req.path}` });
  });

  return app;
}

export async function setupStaticAndViteMiddleware(app: Express, isProd = process.env.NODE_ENV === 'production', httpServer?: import('http').Server, distDirOverride?: string): Promise<void> {
  // Ensure direct setupStaticAndViteMiddleware mounts also block /assets/aistudio/* even if called standalone
  app.use((req, res, next) => {
    if (isBlockedAiStudioAssetPath(req.path)) {
      return res.status(404).json({ success: false, error: 'Not found' });
    }
    next();
  });

  if (!isProd) {
    const vite = await createViteServer({
      configFile: path.resolve(process.cwd(), 'vite.config.ts'),
      server: {
        middlewareMode: true,
        hmr: false,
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
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = distDirOverride || path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }
}
