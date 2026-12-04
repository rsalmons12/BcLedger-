// Usage: npm run reset-password -- you@example.com
// Prompts for nothing: prints a new random password and signs the account out everywhere.
import crypto from 'node:crypto';
import { createPool } from '../lib/db.js';
import { hashPassword } from '../lib/auth.js';

const email = String(process.argv[2] || '').trim().toLowerCase();
if (!email) { console.error('Usage: npm run reset-password -- you@example.com'); process.exit(1); }
const pool = createPool();
const pw = crypto.randomBytes(12).toString('base64url');
const { rows } = await pool.query('UPDATE users SET pass_hash = $1, must_change_password = true WHERE email = $2 RETURNING id', [await hashPassword(pw), email]);
if (!rows[0]) { console.error('No account with that email.'); process.exitCode = 1; }
else {
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [rows[0].id]);
  console.log(`New password for ${email}: ${pw}\nThey will be asked to choose a new one after signing in.`);
}
await pool.end();
