// Square: pull completed payments, fees, refunds and payouts, summarized per day.
import crypto from 'node:crypto';

const BASE = () => process.env.SQUARE_API_BASE || 'https://connect.squareup.com';
const VERSION = '2026-09-16';

// Access tokens are stored encrypted with a key only the server has.
const key = () => crypto.createHash('sha256').update(process.env.LEDGER_SECRET || process.env.DATABASE_URL || 'ledger').digest();
export function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('base64url')).join('.');
}
export function unseal(sealed) {
  const [iv, tag, data] = sealed.split('.').map(s => Buffer.from(s, 'base64url'));
  const d = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

export class SquareError extends Error {}

async function call(token, path, params = {}) {
  const url = new URL(BASE() + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, 'Square-Version': VERSION, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new SquareError('Square did not accept that access token. Check you copied the Production token, not Sandbox.');
  if (res.status === 403) throw new SquareError('That token is missing a permission. It needs to read payments, payouts and locations.');
  if (!res.ok) throw new SquareError(body.errors?.[0]?.detail || `Square returned an error (${res.status}).`);
  return body;
}

async function* pages(token, path, field, params) {
  let cursor;
  for (let i = 0; i < 300; i++) {
    const body = await call(token, path, { ...params, cursor });
    for (const item of body[field] || []) yield item;
    cursor = body.cursor;
    if (!cursor) return;
  }
}

export async function locations(token) {
  const { locations = [] } = await call(token, '/v2/locations');
  return locations.filter(l => l.status !== 'INACTIVE').map(l => ({ id: l.id, name: l.name, business_name: l.business_name, timezone: l.timezone || 'America/Los_Angeles' }));
}

const cents = m => (m && Number.isFinite(Number(m.amount)) ? Number(m.amount) / 100 : 0);
const localDate = (iso, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

// Returns per-day totals between from and to (YYYY-MM-DD, inclusive).
export async function dailyTotals(token, from, to) {
  const locs = await locations(token);
  const tz = Object.fromEntries(locs.map(l => [l.id, l.timezone]));
  const defaultTz = locs[0]?.timezone || 'America/Los_Angeles';
  const begin = new Date(Date.parse(from + 'T00:00:00Z') - 864e5).toISOString();
  const end = new Date(Date.parse(to + 'T00:00:00Z') + 2 * 864e5).toISOString();
  const days = {};
  const day = d => (days[d] ??= { sales: 0, count: 0, fees: 0, refunds: 0, payouts: 0 });
  const inRange = d => d >= from && d <= to;

  for await (const p of pages(token, '/v2/payments', 'payments', { begin_time: begin, end_time: end, limit: 100 })) {
    if (p.status !== 'COMPLETED') continue;
    const d = localDate(p.created_at, tz[p.location_id] || defaultTz);
    if (!inRange(d)) continue;
    const x = day(d);
    x.sales += cents(p.total_money || p.amount_money);
    x.count++;
    for (const f of p.processing_fee || []) x.fees += Math.abs(cents(f.amount_money));
  }
  for await (const r of pages(token, '/v2/refunds', 'refunds', { begin_time: begin, end_time: end, limit: 100 })) {
    if (r.status !== 'COMPLETED') continue;
    const d = localDate(r.created_at, tz[r.location_id] || defaultTz);
    if (!inRange(d)) continue;
    const x = day(d);
    x.refunds += Math.abs(cents(r.amount_money));
    for (const f of r.processing_fee || []) x.fees -= Math.abs(cents(f.amount_money)); // fees Square gave back
  }
  for (const loc of locs) {
    try {
      for await (const p of pages(token, '/v2/payouts', 'payouts', { location_id: loc.id, begin_time: begin, end_time: end, limit: 100 })) {
        if (!['PAID', 'SENT'].includes(p.status)) continue;
        const d = p.arrival_date || localDate(p.created_at, loc.timezone);
        if (inRange(d)) day(d).payouts += cents(p.amount_money);
      }
    } catch (e) {
      if (!(e instanceof SquareError) || !/permission/.test(e.message)) throw e; // payouts are optional
    }
  }
  const round = n => Math.round(n * 100) / 100;
  for (const x of Object.values(days)) for (const k of ['sales', 'fees', 'refunds', 'payouts']) x[k] = round(x[k]);
  return { locations: locs, days };
}
