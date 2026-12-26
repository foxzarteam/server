import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import helmet from 'helmet';
import { CORS_ALLOWED_HEADERS, resolveCorsOrigin } from '../common/cors';
import { captureWhatsappWebhookRawBody } from '../whatsapp/whatsapp-raw-body';

/** JSON apply/KYC payloads (base64 docs). Multipart uploads use multer limits. */
export const JSON_BODY_LIMIT = '20mb';

export function assertProductionSecrets(): void {
  if (process.env.NODE_ENV !== 'production') return;
  if (!(process.env.ADMIN_INTERNAL_KEY ?? '').trim()) {
    throw new Error('ADMIN_INTERNAL_KEY is required in production.');
  }
  if (!(process.env.PAN_ENCRYPTION_KEY ?? '').trim()) {
    throw new Error('PAN_ENCRYPTION_KEY is required in production.');
  }
}

export function nestLoggerLevels(): ('error' | 'warn' | 'log')[] | undefined {
  return process.env.NODE_ENV === 'production' ? ['error', 'warn', 'log'] : undefined;
}

export function applyHttpDefaults(app: NestExpressApplication, apiPrefix: string): void {
  app.setGlobalPrefix(apiPrefix);
  app.use(captureWhatsappWebhookRawBody);
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      hsts:
        process.env.NODE_ENV === 'production'
          ? { maxAge: 15552000, includeSubDomains: true }
          : false,
    }),
  );
  app.use(compression());
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  app.enableCors({
    origin: resolveCorsOrigin(),
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS',
    allowedHeaders: CORS_ALLOWED_HEADERS,
  });
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
      stopAtFirstError: false,
    }),
  );
}
