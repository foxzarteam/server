/// <reference types="express" />
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import express, { Request, Response } from 'express';
import { AppModule } from '../src/app.module';
import { applyHttpDefaults, assertProductionSecrets, nestLoggerLevels } from '../src/http/configure-http';
import { ROOT_PAGE_HTML } from '../src/root-landing';

function isRootGet(req: Request): boolean {
  if (req.method !== 'GET') return false;
  const raw = req.url ?? '/';
  const path = (raw.split('?')[0] || '/').replace(/\/+$/, '') || '/';
  return path === '/' || path === '';
}

let cachedApp: express.Express;

async function createApp(): Promise<express.Express> {
  if (cachedApp) {
    return cachedApp;
  }

  assertProductionSecrets();

  const expressApp = express();
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new ExpressAdapter(expressApp),
    {
      rawBody: true,
      bodyParser: false,
      bufferLogs: true,
      logger: nestLoggerLevels(),
    },
  );
  const config = app.get(ConfigService);
  const prefix = config.get<string>('API_PREFIX', 'api');
  applyHttpDefaults(app, prefix);

  await app.init();
  cachedApp = expressApp;
  return expressApp;
}

export default async function handler(req: Request, res: Response) {
  try {
    if (isRootGet(req)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=3600');
      return res.status(200).send(ROOT_PAGE_HTML);
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log('API Request:', req.method, req.url);
    }

    const app = await createApp();
    return app(req, res);
  } catch (error) {
    console.error('Handler error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Something went wrong. Please try again.',
    });
  }
}

/** Keep the original Meta bytes so X-Hub-Signature-256 can be checked. */
export const config = { api: { bodyParser: false } };
