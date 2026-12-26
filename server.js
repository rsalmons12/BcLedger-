import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, migrate } from './lib/db.js';
import { authRoutes } from './lib/auth.js';
import { loadBook } from './lib/access.js';
import { aiEnabled, aiErrorMessage } from './lib/ai.js';
import { booksRoutes } from './routes/books.js';
import { ledgerRoutes } from './routes/ledger.js';
import { reportsRoutes } from './routes/reports.js';
import { invoicesRoutes } from './routes/invoices.js';
import { attachmentsRoutes } from './routes/attachments.js';
import { checksRoutes } from './routes/checks.js';
import { squareRoutes, startSquareSync } from './routes/square.js';
import { accountantRoutes } from './routes/accountant.js';
import { historyRoutes } from './lib/history.js';
import { jobRoutes } from './lib/jobs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, 'public');

export function createApp(pool) {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.TRUST_PROXY !== '0') app.set('trust proxy', 1); // the host's HTTPS proxy sits in front

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; frame-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'SAMEORIGIN',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use(express.json({ limit: '20mb' }));

  app.get('/healthz', async (req, res) => { await pool.query('SELECT 1'); res.send('ok'); });
  authRoutes(app, pool);

  // Pages: the app needs a session; sign-in and shared invoices don't.
  app.get(['/', '/index.html'], (req, res) => (req.user ? res.sendFile(path.join(pub, 'index.html')) : res.redirect('/login')));
  app.get(['/login', '/login.html'], (req, res) => (req.user && !req.user.must_change_password ? res.redirect('/') : res.sendFile(path.join(pub, 'login.html'))));
  app.get(['/about', '/privacy'], (req, res) => res.sendFile(path.join(pub, 'about.html')));
  app.use(express.static(pub, { index: false }));

  // Every /api/b/:bookId/... route: must be a member; changes need bookkeeper or above.
  const pass = (req, res, next) => next();
  app.use('/api/b/:bookId', loadBook(pool));
  app.use(jobRoutes()); // long Claude jobs answer at once and finish in the background
  app.use(historyRoutes(pool)); // records every change, so it can be undone

  const ledger = ledgerRoutes(pool, pass);
  app.use(booksRoutes(pool, pass));
  app.use(ledger);
  const reports = reportsRoutes(pool, pass);
  app.use(reports);
  app.use(accountantRoutes(pool, reports, ledger));
  app.use(invoicesRoutes(pool, pass, ledger));
  app.use(attachmentsRoutes(pool, ledger));
  app.use(checksRoutes(pool, ledger));
  const square = squareRoutes(pool, ledger);
  app.use(square);
  app.square = square;

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    // The database refuses changes to a closed year; say so plainly.
    if (err.code === 'P0001' && /^Ledger: /.test(err.message || '')) return res.status(409).json({ error: err.message.replace(/^Ledger: /, '') });
    // A failed call to Claude: never pass its status on (a 401 would sign you out), say what to fix.
    const ai = aiErrorMessage(err);
    if (ai) { console.error('Claude API error:', err.status, err.message); return res.status(502).json({ error: ai }); }
    if (!err.expose) console.error(err);
    const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
    res.status(status).json({ error: status === 413 ? 'That file is too large.' : err.expose ? err.message : 'Something went wrong on the server.' });
  });

  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pool = createPool();
  await migrate(pool);
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
  const app = createApp(pool);
  startSquareSync(pool, app.square);
  app.listen(port, host, () => {
    console.log(`Ledger is running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
    console.log(aiEnabled() ? 'Claude features: on' : 'Claude features: off (set ANTHROPIC_API_KEY to turn on)');
  });
}
