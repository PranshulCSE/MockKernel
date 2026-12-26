import express, { type NextFunction, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { loadEnv, validateEnv } from './src/config/env.js';
import './src/models/index.js';
import { createApp } from './src/app.js';
import { connectDB } from './src/config/db.js';

loadEnv();

let appInstance: ReturnType<typeof createApp> | null = null;
let connectPromise: Promise<unknown> | null = null;

async function ensureInitialized(): Promise<ReturnType<typeof createApp>> {
  if (mongoose.connection.readyState !== 1) {
    if (!connectPromise) {
      const env = validateEnv();
      connectPromise = connectDB(env.mongoUri).finally(() => {
        connectPromise = null;
      });
    }
    await connectPromise;
  }

  if (!appInstance) {
    appInstance = createApp();
  }

  return appInstance;
}

const server = express();

server.use(async (req: Request, res: Response, next: NextFunction) => {
  try {
    const app = await ensureInitialized();
    app(req, res, next);
  } catch (err) {
    console.error('[Vercel Server Error]', err);
    next(err);
  }
});

export default server;
