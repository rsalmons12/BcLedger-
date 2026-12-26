// Turns a year of transactions into what Claude reads for "Have Claude check everything":
// grouped summaries (one line per place and category), every big item on its own line,
// and possible duplicates. Each line has an id (G1, T1, D1) that maps back to transactions.
import { merchantKey, normalize } from './categorize.js';

export const BIG = 2500;            // items this size or larger get their own line
const MAX_GROUPS = 350, MAX_BIG = 200, MAX_DUPS = 40;

const r2 = n => Math.round(n * 100) / 100;
const usd = n => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clip = (s, n = 90) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

export function buildReview(rows, { kinds = {}, facts = [] } = {}) {
  const refs = {};
  const out = [];
  const big = rows.filter(t => Math.abs(t.amount) >= BIG).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  const bigShown = big.slice(0, MAX_BIG);
  const bigIds = new Set(bigShown.map(t => t.id));

  // Every big item on its own line.
  bigShown.forEach((t, i) => {
    const id = `T${i + 1}`;
    refs[id] = [t.id];
    out.push(`${id}\t${t.category}\t${t.date}\t${usd(t.amount)}\t${clip(t.description)}${t.payee ? `\tpaid to: ${clip(t.payee, 60)}` : ''}${t.note ? `\tnote: ${clip(t.note, 120)}` : ''}\t${clip(t.account, 30)}`);
  });

  // Everything else, grouped by place, category and direction.
  const groups = new Map();
  for (const t of rows) {
    if (bigIds.has(t.id)) continue;
    const key = `${merchantKey(t.payee || t.description) || normalize(t.description).slice(0, 30)}|${t.category}|${t.amount < 0 ? 'out' : 'in'}`;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { category: t.category, ids: [], total: 0, first: t.date, last: t.date, sample: t.description, payee: t.payee || '', notes: new Set() });
    g.ids.push(t.id);
    g.total = r2(g.total + t.amount);
    if (t.date < g.first) g.first = t.date;
    if (t.date > g.last) g.last = t.date;
    if (String(t.description).length < String(g.sample).length) g.sample = t.description;
    if (t.note && g.notes.size < 2) g.notes.add(clip(t.note, 80));
  }
  const sorted = [...groups.values()].sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  sorted.slice(0, MAX_GROUPS).forEach((g, i) => {
    const id = `G${i + 1}`;
    refs[id] = g.ids;
    out.push(`${id}\t${g.category}\t${g.ids.length} payment${g.ids.length === 1 ? '' : 's'}, ${g.first === g.last ? g.first : `${g.first} to ${g.last}`}\ttotal ${usd(g.total)}\t${clip(g.sample)}${g.payee ? `\tpaid to: ${clip(g.payee, 60)}` : ''}${g.notes.size ? `\tnotes: ${[...g.notes].join('; ')}` : ''}`);
  });
  const rest = sorted.slice(MAX_GROUPS);

  // The same amount, date and description more than once.
  const seen = new Map();
  for (const t of rows) {
    const k = `${t.date}|${t.amount}|${normalize(t.description)}|${t.account}`;
    if (!seen.has(k)) seen.set(k, []);
    seen.get(k).push(t);
  }
  [...seen.values()].filter(v => v.length > 1).sort((a, b) => Math.abs(b[0].amount) - Math.abs(a[0].amount)).slice(0, MAX_DUPS).forEach((v, i) => {
    const id = `D${i + 1}`;
    refs[id] = v.map(t => t.id);
    out.push(`${id}\t${v[0].category}\t${v.length} times on ${v[0].date}\t${usd(v[0].amount)} each\t${clip(v[0].description)}\t${clip(v[0].account, 30)}`);
  });

  // The year in numbers, by category kind.
  const byCat = {};
  for (const t of rows) byCat[t.category] = r2((byCat[t.category] || 0) + t.amount);
  let income = 0, spending = 0;
  for (const [c, v] of Object.entries(byCat)) {
    if (kinds[c] === 'transfer') continue;
    if (v > 0) income = r2(income + v); else spending = r2(spending - v);
  }
  const catLines = Object.entries(byCat).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .map(([c, v]) => `  ${c}${kinds[c] === 'transfer' ? ' (transfer: not counted)' : ''}: ${usd(v)}`);
  const allFacts = [
    ...facts,
    `${rows.length.toLocaleString()} transactions this year. Money in (not counting transfers): ${usd(income)}. Money out: ${usd(spending)}. Net: ${usd(r2(income - spending))}.`,
    `Totals by category:\n${catLines.join('\n')}`,
    big.length > MAX_BIG ? `${big.length - MAX_BIG} more items of ${usd(BIG)} or more aren't listed one by one.` : '',
    rest.length ? `${rest.length} smaller groups (${usd(r2(rest.reduce((s, g) => s + g.total, 0)))} in all) aren't listed.` : '',
  ].filter(Boolean).join('\n');
  return { facts: allFacts, lines: out.join('\n'), refs };
}

// A finding, ready to show and act on: the transactions it's about, with a few to show.
export function resolveFinding(f, refs, byId, categories) {
  const ids = [...new Set((f.refs || []).flatMap(r => refs[String(r).trim().toUpperCase()] || []))];
  const txs = ids.map(id => byId.get(id)).filter(Boolean);
  const suggested = f.kind === 'wrong_category' && categories.includes(f.suggested_category) ? f.suggested_category : '';
  return {
    severity: f.severity, kind: f.kind, title: clip(f.title, 120), detail: String(f.detail || '').slice(0, 800),
    suggested, ids: txs.map(t => t.id).slice(0, 2000), count: txs.length, total: r2(txs.reduce((s, t) => s + t.amount, 0)),
    sample: txs.slice().sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 6)
      .map(t => ({ date: t.date, description: clip(t.payee ? `${t.payee} / ${t.description}` : t.description, 80), amount: t.amount, category: t.category })),
    done: '',
  };
}
