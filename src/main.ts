import { Logger, ValidationPipe, type INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { IoAdapter } from '@nestjs/platform-socket.io';
import helmet from 'helmet';
import { clientIp } from './common/client-ip.js';
import { AppModule } from './app.module.js';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { assertSafeEnv } from './config/validate-env.js';
import { AppLogger } from './core/logs/app-logger.js';
import { LogsService } from './core/logs/logs.service.js';
import { requestLogger } from './core/logs/request-logger.js';
import { securityMonitor } from './core/logs/security-monitor.js';
import { IpBlocklistService } from './core/security/ip-blocklist.service.js';

/** Small socket messages only, and the same origins as the REST API. */
class LimitedIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly origins: string[],
  ) {
    super(app);
  }

  override createIOServer(port: number, options?: Parameters<IoAdapter['createIOServer']>[1]) {
    return super.createIOServer(port, { ...options, maxHttpBufferSize: 64 * 1024, cors: { origin: this.origins, credentials: true } } as typeof options);
  }
}

async function bootstrap() {
  assertSafeEnv();
  // rawBody: kept for signed webhooks (checked against the exact bytes received).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, bufferLogs: true });
  const config = app.get(ConfigService);
  const logs = app.get(LogsService);
  AppLogger.sink = logs;
  app.useLogger(new AppLogger());

  // Only trust X-Forwarded-For from known proxies, or rate limits and logs could be spoofed.
  app.set('trust proxy', config.get<number>('security.trustProxy') ?? 0);
  app.use(clientIp(config.get<string>('security.clientIpHeader')));
  // Blocked addresses are refused here, before helmet, body parsing, logging or any route.
  const blocklist = app.get(IpBlocklistService);
  app.use(blocklist.middleware());
  app.disable('x-powered-by');
  app.use(
    helmet({
      // An API: nothing here should ever be framed or run scripts.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'cross-origin' }, // public images are loaded by the apps
      hsts: { maxAge: 31_536_000, includeSubDomains: true },
    }),
  );
  app.useBodyParser('json', { limit: '1mb' });
  app.useBodyParser('urlencoded', { limit: '100kb', extended: false });
  app.use(requestLogger(logs));
  const origins = config.get<string[]>('corsOrigins') ?? [];
  // After the body parsers (it inspects bodies) and the request logger (it needs the request id).
  const events = app.get(EventEmitter2);
  app.use(securityMonitor(logs, { origins, apiUrl: config.get<string>('apiUrl'), trustProxy: config.get<number>('security.trustProxy') ?? 0, events, blocklist }));
  app.setGlobalPrefix('api');
  app.enableCors({ origin: origins, credentials: true, maxAge: 600 });
  app.useWebSocketAdapter(new LimitedIoAdapter(app, origins));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter(logs, events));
  app.enableShutdownHooks();

  const port = config.get<number>('port') ?? 3000;
  const server = await app.listen(port);
  // Slow-loris protection: drop clients that trickle headers or bodies.
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 10_000;
  const boot = new Logger('Bootstrap');
  boot.log(`API on :${port} (${config.get('solana.cluster')})`);
  // Off is only right for a local copy sharing the production database. On the deployed API it means
  // challenges never start, days are never checked and nothing settles.
  if (process.env.SCHEDULED_JOBS === 'false') boot.warn('SCHEDULED_JOBS=false: no challenge starts, day checks or settlement will run on this server');
  if (process.env.CHAIN_WORKERS === 'false') boot.warn('CHAIN_WORKERS=false: no escrows will be created or settled on-chain by this server');
}

process.on('unhandledRejection', (reason) => {
  void AppLogger.sink?.error('Process', reason instanceof Error ? reason : new Error(String(reason)));
});

await bootstrap();
