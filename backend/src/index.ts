import 'dotenv/config';
import { env } from './lib/env';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { logger } from './lib/logger';
import { authenticate } from './middleware/auth';
import authRouter from './routes/auth';
import usersRouter from './routes/users';
import pronosticsRouter from './routes/pronostics';
import resultsRouter from './routes/results';
import subscribersRouter from './routes/subscribers';
import plansRouter from './routes/plans';
import smsRouter from './routes/sms';
import dashboardRouter from './routes/dashboard';
import settingsRouter from './routes/settings';
import sportsRouter from './routes/sports';
import { smsAdapter } from './adapters/sms.adapter';
import { handleIncomingSms } from './services/sms.service';
import paymentsRouter from './routes/payments';
import leadsRouter from './routes/leads';

const app = express();

app.use(helmet());
const allowedOrigins = ['http://localhost:3000', 'http://localhost:5173', ...(env.FRONTEND_URL ? [env.FRONTEND_URL] : [])];
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)),
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());
app.use(morgan('combined', { stream: { write: (msg) => logger.info(msg.trim()) } }));

app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// Public auth routes
app.use('/api/auth', authRouter);

// ── Webhook paiement ONatel — public ─────────────────────────────────────────
// URL à transmettre à ONatel : POST https://[domaine]/api/payments/webhook/onatel
app.use('/api/payments', paymentsRouter);

// ── Webhook SMS public — ONatel envoie sans token ─────────────────────────────
// URL à configurer chez ONatel : POST https://votre-domaine.com/api/sms/webhook
// Champs attendus (ONatel HTTP) : from / msisdn / sender + text / body / message
app.post('/api/sms/webhook', async (req, res) => {
  try {
    const phone: string = req.body.from || req.body.msisdn || req.body.sender || '';
    const body: string  = req.body.text || req.body.body  || req.body.message || '';
    if (phone && body) {
      // Traitement asynchrone — on répond 200 immédiatement pour éviter les retries
      handleIncomingSms(phone, body).catch((err: Error) =>
        logger.error('[Webhook SMS] Erreur traitement:', err.message)
      );
    }
  } catch (err) {
    logger.error('[Webhook SMS] Erreur:', err);
  }
  // Toujours 200 pour éviter les renvois côté opérateur
  res.json({ status: 'ok' });
});

// Protected routes
app.use('/api/users', usersRouter);
app.use('/api/pronostics', authenticate, pronosticsRouter);
app.use('/api/results', authenticate, resultsRouter);
app.use('/api/subscribers', authenticate, subscribersRouter);
app.use('/api/plans', authenticate, plansRouter);
app.use('/api/sms', authenticate, smsRouter);
app.use('/api/dashboard', authenticate, dashboardRouter);
app.use('/api/settings', authenticate, settingsRouter);
app.use('/api/sports', authenticate, sportsRouter);
app.use('/api/leads', authenticate, leadsRouter);

app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  logger.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const server = app.listen(env.PORT, () => {
  logger.info(`Backend API running on http://0.0.0.0:${env.PORT}`);

  // ── Handler SMS entrants via SMPP (deliver_sm) ───────────────────────────
  if (smsAdapter.onInbound) {
    smsAdapter.onInbound((phone, body) =>
      handleIncomingSms(phone, body).then(() => {})
    );
    logger.info('[SMS] Handler SMS entrant (SMPP deliver_sm) actif.');
  }
});

// ── Arrêt propre (PM2 envoie SIGINT au restart, SIGTERM au stop) ─────────────
// Libère la session SMPP chez ONatel pour que le redémarrage suivant puisse se
// connecter immédiatement (sinon bind refusé, status 13).
let stopping = false;
async function gracefulShutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info(`[Arrêt] Signal ${signal} reçu, fermeture en cours...`);
  server.close();
  try {
    await smsAdapter.shutdown?.();
  } catch (err: any) {
    logger.error(`[Arrêt] Erreur fermeture SMS: ${err.message}`);
  }
  process.exit(0);
}
process.on('SIGINT', () => { void gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { void gracefulShutdown('SIGTERM'); });

export default app;
