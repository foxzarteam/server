import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { applyHttpDefaults, assertProductionSecrets, nestLoggerLevels } from './http/configure-http';
import { ROOT_PAGE_HTML } from './root-landing';

// Graph and Supabase are IPv4. A stuck IPv6 attempt was holding WhatsApp replies for seconds.
setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamilyAttemptTimeout(250);

async function bootstrap() {
  try {
    assertProductionSecrets();
  } catch (err) {
    console.error('FATAL:', err instanceof Error ? err.message : err);
    process.exit(1);
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    bodyParser: false,
    bufferLogs: true,
    logger: nestLoggerLevels(),
  });
  const config = app.get(ConfigService);
  const port = config.get<number>('PORT', 3000);
  const prefix = config.get<string>('API_PREFIX', 'api');

  const http = app.getHttpAdapter().getInstance();
  http.get('/', (_req, res) => {
    res.type('html').set('Cache-Control', 'public, max-age=300').send(ROOT_PAGE_HTML);
  });

  applyHttpDefaults(app, prefix);

  await app.listen(port);
  if (process.env.NODE_ENV !== 'production') {
    console.log(`Bankers API running at http://localhost:${port}/${prefix}`);
  }
}

bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
  process.exit(1);
});
