// Accounts and sessions: scrypt password hashes, random session tokens stored
// only as SHA-256 hashes, httpOnly cookies, CSRF header check, login rate limit.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { createBook, tx } from './db.js';

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'ledger_sid';
const SESSION_DAYS = 30;
const SCRYPT = { N: 16384, r: 8, p: 1 };

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw, stored) {
  const [alg, salt, key] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(String(pw), Buffer.from(salt, 'base64'), want.length, SCRYPT);
  return crypto.timingSafeEqual(got, want);
}

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export const validEmail = e => typeof e === 'string' && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Use at least 10 characters.';
  if (pw.length > 200) return 'That password is too long.';
  return null;
}

// At most 10 failed sign-ins per email+IP per 15 minutes (per server instance).
const attempts = new Map();
function limited(key) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter(t => now - t < 15 * 60 * 1000);
  list.length ? attempts.set(key, list) : attempts.delete(key);
  return list.length >= 10;
}
const fail = key => attempts.set(key, [...(attempts.get(key) || []), Date.now()]);

export function authRoutes(app, pool) {
  const secure = process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === '1';
  const signupOpen = async () => process.env.ALLOW_SIGNUP === '1' || (await pool.query('SELECT COUNT(*)::int n FROM users')).rows[0].n === 0;

  async function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))", [sha(token), userId, SESSION_DAYS]);
    await pool.query('DELETE FROM sessions WHERE expires_at < now()');
    res.cookie(COOKIE, token, { httpOnly: true, secure, sameSite: 'lax', maxAge: SESSION_DAYS * 864e5, path: '/' });
  }

  // Attach req.user when the cookie names a live session.
  app.use(async (req, res, next) => {
    const token = readCookie(req, COOKIE);
    if (token) {
      const { rows } = await pool.query(
        `SELECT u.id, u.email, u.name, u.is_admin, u.must_change_password FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha(token)]);
      if (rows[0]) req.user = rows[0];
    }
    next();
  });

  // Cross-site forms can't send custom headers, so requiring one on every
  // state-changing API call blocks CSRF (SameSite cookies are a second layer).
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-Ledger') !== '1') return res.status(403).json({ error: 'Missing request header.' });
    next();
  });

  app.get('/api/auth/status', async (req, res) => res.json({
    signedIn: !!req.user, email: req.user?.email || null, signupOpen: await signupOpen(),
    mustChangePassword: !!req.user?.must_change_password,
  }));

  app.post('/api/auth/signup', async (req, res) => {
    if (!(await signupOpen())) return res.status(403).json({ error: 'Sign-ups are closed on this site.' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = req.body?.password;
    if (!validEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    const hash = await hashPassword(password);
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const userId = await tx(pool, async c => {
      // The very first account runs the site.
      const { rows: [{ n }] } = await c.query('SELECT COUNT(*)::int n FROM users');
      const { rows } = await c.query('INSERT INTO users (email, pass_hash, name, is_admin) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING RETURNING id', [email, hash, name, n === 0]);
      if (!rows[0]) return null;
      await createBook(c, { name: 'My business', kind: 'business', ownerId: rows[0].id });
      return rows[0].id;
    });
    if (!userId) return res.status(409).json({ error: 'An account with that email already exists. Sign in instead.' });
    await startSession(res, userId);
    res.json({ ok: true });
  });

  app.post('/api/auth/login', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const key = `${email}|${req.ip}`;
    if (limited(key)) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
    const { rows } = await pool.query('SELECT id, pass_hash FROM users WHERE email = $1', [email]);
    // Hash even for unknown emails so response time doesn't reveal which emails exist.
    const ok = rows[0] ? await verifyPassword(req.body?.password || '', rows[0].pass_hash) : (await hashPassword('x'), false);
    if (!ok) { fail(key); return res.status(401).json({ error: 'Wrong email or password.' }); }
    attempts.delete(key);
    await startSession(res, rows[0].id);
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', async (req, res) => {
    const token = readCookie(req, COOKIE);
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha(token)]);
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.post('/api/auth/password', async (req, res) => {
    if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
    const { rows } = await pool.query('SELECT pass_hash FROM users WHERE id = $1', [req.user.id]);
    if (!(await verifyPassword(req.body?.current || '', rows[0].pass_hash))) return res.status(400).json({ error: 'Current password is wrong.' });
    const problem = passwordProblem(req.body?.next);
    if (problem) return res.status(400).json({ error: problem });
    if (req.body.next === req.body.current) return res.status(400).json({ error: 'Choose a different password from the current one.' });
    await pool.query('UPDATE users SET pass_hash = $1, must_change_password = false WHERE id = $2', [await hashPassword(req.body.next), req.user.id]);
    await pool.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash != $2', [req.user.id, sha(readCookie(req, COOKIE))]);
    res.json({ ok: true });
  });

  // Everything else under /api needs a signed-in user who has set their own password.
  app.use('/api', (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
    if (req.user.must_change_password) return res.status(403).json({ error: 'Set your own password first.', mustChangePassword: true });
    next();
  });
}

// For "give out logins": a readable temporary password.
export function tempPassword() {
  const words = crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x');
  return `${words.slice(0, 4)}-${words.slice(4, 8)}-${words.slice(8, 12)}`;
}
