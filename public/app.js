import { $, $$, esc, fmt, fmt0, amtCell, MONTHS, monthName, api, toast, ctx, can, B, today, plural, dialog, closeDialog, catOptions as catOpts } from './lib.js';
import * as invoices from './invoices.js';
import * as reports from './reports.js';
import * as budgets from './budgets.js';
import * as documents from './documents.js';
import * as settings from './settings.js';
import * as checks from './checks.js';
import * as review from './review.js';
import * as months from './months.js';
import * as yearend from './yearend.js';
import * as cpa from './cpa.js';
import * as suspect from './suspect.js';
import * as history from './history.js';

const short = n => n < 0 ? '−' + short(-n) : Math.abs(n) >= 1000 ? '$' + (n / 1000).toFixed(Math.abs(n) >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : '$' + Math.round(n);
const prevMonth = k => { let [y, m] = k.split('-').map(Number); m--; if (!m) { m = 12; y--; } return `${y}-${String(m).padStart(2, '0')}`; };
const SRC = { rule: 'your rule', claude: 'Claude', final: 'Claude', manual: '', auto: '' };

const S = { data: null, period: '', q: '', cat: '', acct: '', dir: '', reviewMonth: '', sel: new Set(), lim: 200, kinds: {}, only: null, onlyLabel: '' };

async function load() {
  S.data = await api(B('/data'));
  S.kinds = Object.fromEntries(S.data.categories.map(c => [c.name, c.kind]));
  const months = monthsList();
  if (!S.period || (S.period !== 'all' && !months.includes(S.period) && !S.period.match(/^\d{4}$/))) S.period = months[0] || 'all';
  render();
}

const monthsList = () => [...new Set(S.data.transactions.map(t => t.date.slice(0, 7)))].sort().reverse();
const inPeriod = (t, p = S.period) => p === 'all' || t.date.startsWith(p);

function totals(p) {
  let inc = 0, out = 0;
  for (const t of S.data.transactions) {
    if (!inPeriod(t, p)) continue;
    const k = S.kinds[t.category] || 'spend';
    if (k === 'income') inc += t.amount;
    else if (k === 'spend') out -= t.amount;
  }
  return { inc, out, net: inc - out };
}

function render() {
  const has = S.data.transactions.length > 0;
  $('#main').hidden = !has;
  $('#empty').hidden = has;
  $('#export').hidden = !has;
  $('#export').href = B('/export.csv');
  $('#exportx').href = B('/export.xlsx');
  $('#exportx').hidden = !has;
  $('#period').hidden = !has;
  renderPeriod(); renderDropSide();
  if (!has) return;
  renderSummary(); renderClaude(); renderSuspect(); renderReview(); renderMonthTable(); renderBuckets(); drawChart(); renderFilters(); renderTable(); renderAdmin();
}

function renderPeriod() {
  const months = monthsList();
  const years = [...new Set(months.map(m => m.slice(0, 4)))];
  $('#period').innerHTML = `<option value="all">All time</option>` +
    years.map(y => `<option value="${y}">${y}, full year</option>`).join('') +
    months.map(m => `<option value="${m}">${monthName(m)}</option>`).join('');
  $('#period').value = S.period;
}

function renderDropSide() {
  const d = S.data;
  if (S.busy) { $('#dropside').innerHTML = `<div class="busy"><span class="spin"></span>${esc(S.busy)}</div>`; return; }
  const unc = d.transactions.filter(t => t.category === 'Uncategorized').length;
  const accts = new Set(d.transactions.map(t => t.account)).size;
  $('#dropside').innerHTML = d.transactions.length
    ? `<b>${d.transactions.length.toLocaleString()} transactions across ${accts} account${accts === 1 ? '' : 's'}</b>
       <span>${unc ? `${unc} still need a category.` : 'Everything is filed.'} ${d.ai ? 'PDFs are read by Claude.' : 'PDFs are read from their text.'}</span>`
    : `<b>Nothing imported yet</b><span>${d.ai ? 'Claude is connected: PDFs are read directly, and leftovers can be sorted for you.' : 'Works offline. Connect Claude to read PDFs better and sort leftovers (see the README).'}</span>`;
}

function periodLabel(p = S.period) { return p === 'all' ? 'All time' : p.length === 4 ? p : monthName(p); }

function renderSummary() {
  const cur = totals(S.period);
  const isMonth = /^\d{4}-\d{2}$/.test(S.period);
  const prev = isMonth ? totals(prevMonth(S.period)) : null;
  const hasPrev = prev && S.data.transactions.some(t => t.date.startsWith(prevMonth(S.period)));
  const todo = review.count(S.data);
  const verb = cur.net >= 0 ? `kept ${fmt0(cur.net)}` : `overspent by ${fmt0(-cur.net)}`;
  $('#headline').textContent = `${periodLabel()}: ${fmt0(cur.out)} out, ${fmt0(cur.inc)} in, ${verb}`;
  const delta = (a, b, upIsBad) => {
    if (!hasPrev || !b) return `<span class="d">${isMonth ? 'No earlier month to compare' : ' '}</span>`;
    const pct = Math.round(((a - b) / Math.abs(b)) * 100);
    const cls = pct === 0 ? '' : (pct > 0) === upIsBad ? 'up' : 'down';
    return `<span class="d ${cls}">${pct > 0 ? '+' : ''}${pct}% vs ${monthName(prevMonth(S.period), true)}</span>`;
  };
  const savings = cur.inc > 0 ? Math.round((cur.net / cur.inc) * 100) : null;
  $('#kpis').innerHTML = `
    <div class="kpi out"><div class="l">Spent</div><div class="v">${fmt0(cur.out)}</div>${delta(cur.out, prev?.out, true)}</div>
    <div class="kpi"><div class="l">Earned</div><div class="v">${fmt0(cur.inc)}</div>${delta(cur.inc, prev?.inc, false)}</div>
    <div class="kpi"><div class="l">Net</div><div class="v">${cur.net < 0 ? '−' : ''}${fmt0(Math.abs(cur.net))}</div><span class="d">${savings !== null ? `${savings}% of income kept` : ' '}</span></div>
    <div class="kpi"><div class="l">To review</div><div class="v">${todo}</div>${todo ? `<button id="showunc">Review them</button>` : '<span class="d">All filed</span>'}</div>`;
  const b = $('#showunc');
  if (b) b.onclick = () => $('#review').scrollIntoView({ behavior: 'smooth' });
}

// Claude does the work: one button runs everything, and the page says plainly when Claude
// isn't answering (Ledger then falls back to simple rules, which leaves far more for you).
function renderClaude() {
  const el = $('#claudebar'), d = S.data, edit = can('write');
  const waiting = d.transactions.filter(t => ['Uncategorized', 'Checks & payments to review', 'Large items to sort'].includes(t.category)).length;
  const off = d.imports.filter(i => i.check && !i.check.ok).length;
  if (!d.transactions.length) { el.hidden = true; return; }
  el.hidden = false;
  // A Claude job still running (started before a reload, or from another device): say so, and
  // refresh the page when it's done.
  const job = (d.jobs || [])[0];
  if (job && !S.waitingJob) {
    const names = { '/autopilot': 'Let Claude do it', '/repair': 'Fix my books', '/yearend/finish': 'Have Claude finish', '/review': 'Claude’s check', '/ai/sort': 'Claude sorting' };
    el.innerHTML = `<div class="panel claudebar"><h2>Claude is working…</h2><p><b>${esc(names[job.path] || 'A Claude job')}</b> started ${job.seconds < 90 ? 'just now' : `${Math.round(job.seconds / 60)} minutes ago`}${job.note ? ` · <b>${esc(job.note)}</b>` : ''}. You can leave this page; the work keeps going. This updates by itself when it’s done.</p></div>`;
    clearTimeout(S.jobPoll); S.jobPoll = setTimeout(() => load().catch(() => {}), 5000);
    return;
  }
  if (!d.ai || d.aiProblem) {
    el.innerHTML = `<div class="panel claudebar warn"><h2>Claude isn’t doing the work right now</h2>
      <p>${d.ai ? `<b>${esc(d.aiProblem)}</b>` : 'Claude isn’t set up: add <b>ANTHROPIC_API_KEY</b> on Render.'}
      Until it’s fixed, Ledger reads statements and sorts with simple rules, which is why so much is landing on you${waiting || off ? ` (${[waiting && `${waiting.toLocaleString()} to sort`, off && `${off} statement${off === 1 ? '' : 's'} that don’t add up`].filter(Boolean).join(', ')})` : ''}.</p>
      ${d.ai && edit ? '<button class="btn" id="autopilot">Try again: let Claude do it</button>' : ''}</div>`;
  } else {
    el.innerHTML = `<div class="panel claudebar"><h2>${waiting || off ? 'Let Claude do the work' : 'Claude is on'}</h2>
      <p>${waiting || off ? `${[waiting && `${waiting.toLocaleString()} transaction${waiting === 1 ? '' : 's'} to sort`, off && `${off} statement${off === 1 ? '' : 's'} that don’t add up`].filter(Boolean).join(' and ')}. ` : ''}
      Claude reads every statement again and keeps a reading only if it balances, sorts everything under $25,000, and decides the write-off questions. Anything $25,000 or more stays for you.
      It’s one change: <b>History → Undo</b> puts it all back.</p>
      ${edit ? `<button class="btn ${waiting || off ? 'primary' : 'ghost'}" id="autopilot">Let Claude do it</button>` : ''}</div>`;
  }
  $('#autopilot')?.addEventListener('click', async e => {
    const b = e.target; b.disabled = true; b.textContent = 'Claude is working… (this can take several minutes; you can leave the page)';
    const tick = ev => { if (ev.detail.path === '/autopilot') b.textContent = `Claude is working… ${Math.floor(ev.detail.seconds / 60)}:${String(ev.detail.seconds % 60).padStart(2, '0')}${ev.detail.note ? ` · ${ev.detail.note}` : ''} (you can leave the page)`; };
    addEventListener('ledger:job', tick); S.waitingJob = true;
    try {
      const r = await api(B('/autopilot'), { method: 'POST' }).finally(() => { removeEventListener('ledger:job', tick); S.waitingJob = false; });
      await load(); yearend.updateTab();
      const parts = [r.reread && `re-read ${r.reread} statement${r.reread === 1 ? '' : 's'} so they balance`,
        r.switched && `switched ${r.switched} line${r.switched === 1 ? '' : 's'} between money in and out (each one makes its statement add up and says so in its wording)`,
        r.sorted && `sorted ${r.sorted.toLocaleString()} it was sure of`, r.unsure && `left ${r.unsure} it wasn’t sure of as suggestions for you`,
        r.decided && `decided ${r.decided.toLocaleString()} write-off question${r.decided === 1 ? '' : 's'}`, (r.junk + r.dups) && `removed ${r.junk + r.dups} bad or doubled line${r.junk + r.dups === 1 ? '' : 's'}`].filter(Boolean);
      const left = [r.tooBig && `${r.tooBig} item${r.tooBig === 1 ? '' : 's'} of $25,000+ for you to file`, r.unnamedChecks && `${r.unnamedChecks} check${r.unnamedChecks === 1 ? '' : 's'} with no payee`,
        r.offLeft && `${r.offLeft} statement${r.offLeft === 1 ? '' : 's'} still off (see below)`].filter(Boolean);
      toast(`Claude ${parts.length ? parts.join(', ') : 'found nothing to change'}.${left.length ? ` Left for you: ${left.join('; ')}.` : ''} Undo it from History if anything looks wrong.`, [], 30000);
    } catch (err) { toast(err.message); await load().catch(() => {}); }
  });
}

function renderSuspect() {
  suspect.render($('#suspect'), {
    transactions: S.data.transactions, imports: S.data.imports, canWrite: can('write'),
    fix: async () => {
      const tick = ev => { if (ev.detail.path === '/repair') toast(`Fixing your books… ${Math.floor(ev.detail.seconds / 60)}:${String(ev.detail.seconds % 60).padStart(2, '0')}${ev.detail.note ? ` · ${ev.detail.note}` : ''}. You can leave the page.`); };
      addEventListener('ledger:job', tick);
      try {
        const r = await api(B('/repair'), { method: 'POST' }).finally(() => removeEventListener('ledger:job', tick));
        S.only = null; await load(); yearend.updateTab();
        const parts = [r.reread && `read ${r.reread} statement${r.reread === 1 ? '' : 's'} again`, r.split && `split ${r.split} line${r.split === 1 ? '' : 's'} of checks run together`,
          r.junk && `removed ${r.junk} balance line${r.junk === 1 ? '' : 's'}`, r.dups && `removed ${r.dups} line${r.dups === 1 ? '' : 's'} imported twice`].filter(Boolean);
        const undo = { label: 'Undo', run: async () => {
          for (let i = 0; i < r.added.length; i += 500) await api(B('/transactions/bulk'), { json: { ids: r.added.slice(i, i + 500), remove: true } });
          await api(B('/transactions/restore'), { json: { rows: r.removed } }); await load(); toast('Undone.');
        } };
        const left = S.data.imports.filter(i => i.check && !i.check.ok).length;
        toast(`${parts.length ? 'Done: ' + parts.join(', ') + '.' : 'Nothing needed fixing.'}${r.notReread ? ` ${r.notReread} older PDF statement${r.notReread === 1 ? ' wasn’t' : 's weren’t'} kept, so ${r.notReread === 1 ? 'it' : 'they'} couldn’t be read again: remove ${r.notReread === 1 ? 'it' : 'them'} under Statements and drop ${r.notReread === 1 ? 'it' : 'them'} in again.` : ''}${left ? ` ${left} statement${left === 1 ? ' still doesn’t' : 's still don’t'} add up.` : ''}`,
          r.added.length || r.removed.length ? [undo] : [], 30000);
      } catch (e) { toast(e.message); }
    },
    renameAll: async (froms, to) => {
      if (!confirm(`Put all ${froms.length} statements (${froms.join(', ')}) in “${to}”?`)) return;
      let moved = 0;
      try {
        for (const from of froms) moved += (await api(B('/accounts/rename'), { json: { from, to } })).moved;
        await load();
        toast(`Moved ${moved} line${moved === 1 ? '' : 's'} to ${to}. Month by month now shows which months ${to} has and which are missing.`);
      } catch (e) { toast(e.message); await load(); }
    },
    rename: async (from, to) => {
      if (!confirm(`Move every line in “${from}” to “${to}”?`)) return;
      try {
        const r = await api(B('/accounts/rename'), { json: { from, to } });
        await load();
        toast(`Moved ${r.moved} line${r.moved === 1 ? '' : 's'} to ${to}${r.removed.length ? `, and removed ${r.removed.length} already there` : ''}.`, r.removed.length ? [undoRestore(r.removed)] : []);
      } catch (e) { toast(e.message); }
    },
    show: (list, label) => { S.only = new Set(list.map(t => t.id)); S.onlyLabel = label; S.lim = 500; render(); $('#txsec').scrollIntoView({ behavior: 'smooth' }); },
    // Switch lines between money in and money out (the gap finder's fix). Undo puts them back.
    flip: async list => {
      try {
        for (const t of list) await api(B(`/transactions/${t.id}`), { method: 'PATCH', json: { flip: true } });
        await load(); yearend.updateTab();
        toast(`Switched ${list.length === 1 ? 'it' : `${list.length} lines`}. Undo it from History if that was wrong.`);
      } catch (e) { toast(e.message); }
    },
    remove: async list => {
      const ids = list.map(t => t.id), before = snapshot(ids);
      try {
        for (let i = 0; i < ids.length; i += 500) await api(B('/transactions/bulk'), { json: { ids: ids.slice(i, i + 500), remove: true } });
        S.only = null; await load(); yearend.updateTab();
        toast(`Removed ${ids.length.toLocaleString()} line${ids.length === 1 ? '' : 's'}.`, [undoRestore(before)], 15000);
      } catch (e) { toast(e.message); }
    },
  });
}

function renderReview() {
  const words = searchWords();
  // Month bubbles in To review: a bubble picked there wins; otherwise the month picked at the top.
  const sel = S.reviewMonth || (/^\d{4}-\d{2}$/.test(S.period) ? S.period : 'all');
  const months = words.length ? null : { sel, pick: m => { S.reviewMonth = m; renderReview(); } };
  review.render($('#review'), { data: S.data, months, search: words.length ? { q: S.q.trim(), match: t => matches(t, words), clear: () => setSearch('') } : null, catOptions: (sel, blank) => catOptions(sel, blank), fileTx, reload: load,
    showCategory: c => { S.cat = c; S.period = 'all'; S.lim = 500; render(); $('#txsec').scrollIntoView({ behavior: 'smooth' }); } });
}

function renderMonthTable() {
  const year = S.period && S.period !== 'all' ? S.period.slice(0, 4) : '';
  months.renderMonths($('#monthsec'), { data: S.data, kinds: S.kinds, year, open: m => { S.period = m; S.lim = 200; S.cat = ''; render(); $('#txsec').scrollIntoView({ behavior: 'smooth' }); } });
}

// File one transaction. Ledger learns the merchant and files the others like it; the toast can take that back.
async function fileTx(id, cat) {
  const before = snapshot([id]);
  try {
    const r = await api(B(`/transactions/${encodeURIComponent(id)}`), { method: 'PATCH', json: { category: cat } });
    await load();
    const ids = r.learned.map(x => x.id), pat = r.learned[0]?.pattern;
    const forget = async () => { for (const rid of ids) await api(B(`/rules/${rid}`), { method: 'DELETE' }); };
    toast(pat ? `Filed this one as ${cat}. Nothing else moved.${r.suggested ? ` ${r.suggested} more from “${pat}” wait in To review with ${cat} filled in.` : ` Next time “${pat}” comes up, ${cat} is suggested.`}` : `Filed as ${cat}.`, [
      ...(pat ? [{ label: 'Don\u2019t suggest it', run: async () => { await forget(); await load(); toast(`Only this one is ${cat}.`); } }] : []),
      { label: 'Undo', run: async () => { await forget(); await api(B('/transactions/restore'), { json: { rows: before } }); await load(); toast('Undone.'); } },
    ], 12000);
  } catch (err) { toast(err.message); load(); }
}

function renderBuckets() {
  const sums = {};
  for (const t of S.data.transactions) {
    if (!inPeriod(t) || (S.kinds[t.category] || 'spend') !== 'spend') continue;
    sums[t.category] = (sums[t.category] || 0) - t.amount;
  }
  const rows = Object.entries(sums).filter(([, v]) => v > 0.005).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((a, [, v]) => a + v, 0);
  const max = rows[0]?.[1] || 1;
  const months = S.period === 'all' ? 0 : S.period.length === 4 ? 12 : 1;
  const budget = c => { const b = S.data.categories.find(x => x.name === c)?.budget; return b && months ? b * months : null; };
  $('#bucketHint').textContent = rows.length ? 'Click a bucket to see its transactions' : '';
  $('#buckets').innerHTML = rows.length ? rows.map(([c, v]) =>
    `<button class="brow${S.cat === c ? ' on' : ''}" data-c="${esc(c)}"><span class="n">${esc(c)}</span><span class="bar" style="width:${(v / max * 100).toFixed(1)}%"></span><span class="a">${fmt0(v)}<small>${Math.round(v / total * 100)}%</small></span>${budget(c) ? `<span class="budget${v > budget(c) ? ' over' : ''}">${v > budget(c) ? `${fmt0(v - budget(c))} over budget` : `${fmt0(budget(c) - v)} left of ${fmt0(budget(c))}`}</span>` : ''}</button>`).join('')
    : '<p class="hint">No spending in this period.</p>';
  $('#buckets').querySelectorAll('.brow').forEach(b => b.onclick = () => {
    S.cat = S.cat === b.dataset.c ? '' : b.dataset.c; S.lim = 200;
    renderBuckets(); renderFilters(); renderTable();
    if (S.cat) $('#txsec').scrollIntoView({ behavior: 'smooth' });
  });
}

function drawChart() {
  const svg = $('#chart');
  const W = svg.clientWidth, H = svg.clientHeight;
  if (!W || !H) return;
  const all = monthsList().slice().reverse();
  const end = /^\d{4}-\d{2}$/.test(S.period) ? all.indexOf(S.period) : all.length - 1;
  const months = all.slice(Math.max(0, end - 11), end + 1);
  const data = months.map(m => ({ m, ...totals(m) }));
  const max = Math.max(1, ...data.map(d => Math.max(d.out, d.inc)));
  const step = 10 ** Math.floor(Math.log10(max));
  const top = Math.ceil(max / step / 2) * step * 2 || 1;
  const L = 48, R = 8, T = 22, B = 26, ph = H - T - B, pw = W - L - R;
  const y = v => T + ph - (v / top) * ph;
  const gw = pw / Math.max(1, data.length), bw = Math.max(3, Math.min(26, gw * 0.32));
  let s = '';
  for (const v of [0, top / 2, top]) s += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${short(v)}</text>`;
  data.forEach((d, i) => {
    const cx = L + gw * i + gw / 2;
    const sel = d.m === S.period;
    if (sel) s += `<rect x="${cx - gw / 2 + 2}" y="${T - 18}" width="${gw - 4}" height="${ph + 18}" fill="var(--redsoft)" rx="4"/>`;
    s += `<rect x="${cx - bw - 1}" y="${y(Math.max(0, d.out))}" width="${bw}" height="${Math.max(0, y(0) - y(Math.max(0, d.out)))}" fill="var(--red)"/>`;
    s += `<rect x="${cx + 1}" y="${y(Math.max(0, d.inc))}" width="${bw}" height="${Math.max(0, y(0) - y(Math.max(0, d.inc)))}" fill="var(--ink)"/>`;
    const showLabel = W >= 520 || i % 2 === (data.length - 1) % 2;
    if (showLabel) s += `<text x="${cx}" y="${H - 6}" text-anchor="middle" ${sel ? 'style="fill:var(--ink);font-weight:700"' : ''}>${monthName(d.m, true).slice(0, 3)}${d.m.endsWith('-01') || i === 0 ? ' ’' + d.m.slice(2, 4) : ''}</text>`;
    if (sel) s += `<text x="${cx}" y="${T - 6}" text-anchor="middle" style="fill:var(--ink);font-weight:700">${short(d.net)} net</text>`;
    s += `<rect class="mhit" data-m="${d.m}" x="${cx - gw / 2}" y="${T}" width="${gw}" height="${ph + B}" fill="transparent"><title>${monthName(d.m)}: ${fmt0(d.out)} out, ${fmt0(d.inc)} in</title></rect>`;
  });
  svg.innerHTML = s;
  svg.querySelectorAll('.mhit').forEach(r => r.onclick = () => { S.period = r.dataset.m; S.lim = 200; render(); });
}
const chartObserver = new ResizeObserver(() => { if (S.data?.transactions.length) drawChart(); });
chartObserver.observe($('#fig'));

const catOptions = (selected, withAll) => catOpts(S.data.categories, selected, withAll || undefined);

function renderFilters() {
  $('#fcat').innerHTML = catOptions(S.cat, 'All categories');
  const accts = [...new Set(S.data.transactions.map(t => t.account))].sort();
  $('#facct').innerHTML = `<option value="">All accounts</option>` + accts.map(a => `<option${a === S.acct ? ' selected' : ''}>${esc(a)}</option>`).join('');
  $('#facct').hidden = accts.length < 2;
  const unc = S.data.transactions.filter(t => t.category === 'Uncategorized' && t.source !== 'manual').length;
  $('#aisort').hidden = !(S.data.ai && unc);
  $('#aisort').textContent = `Sort ${unc} uncategorized with Claude`;
  $('#bulkcat').innerHTML = catOptions('');
}

// Search ignores capitals, spaces and punctuation ("cashapp" finds "CASH APP*JOHN"), and every
// word has to match somewhere: description, payee, note, category, account, check number or amount.
const squash = s => String(s || '').toLowerCase().replace(/[^a-z0-9.]+/g, '');
const searchText = t => squash([t.description, t.payee, t.note, t.category, t.account, t.check_no && `check${t.check_no}`].join(' '));
// Banks print the same service in different ways.
const ALIASES = { cashapp: ['cashapp', 'sqcash', 'squarecash', 'sqc'], squarecash: ['cashapp', 'sqcash', 'squarecash', 'sqc'], venmo: ['venmo'], zelle: ['zelle'],
  paypal: ['paypal'], amazon: ['amazon', 'amzn'], amzn: ['amazon', 'amzn'], check: ['check', 'chk'], wire: ['wire'] };
// "over 100000", ">100k", "under 50" or "between 200k and 600k" look for amounts by size, in or out.
const num = w => { const m = /^\$?([\d,]*\.?\d+)(k|m)?$/i.exec(w); return m ? Number(m[1].replace(/,/g, '')) * ({ k: 1e3, m: 1e6 }[(m[2] || '').toLowerCase()] || 1) : NaN; };
function sizeOf(words) {
  let min = -Infinity, max = Infinity, any = false;
  const rest = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i].toLowerCase(), glued = /^(>=?|<=?)(.+)$/.exec(w);
    const op = glued ? glued[1] : w, n = glued ? num(glued[2]) : num(words[i + 1] || '');
    if (/^(over|above|>=?|min)$/.test(op) && !isNaN(n)) { min = n; any = true; if (!glued) i++; continue; }
    if (/^(under|below|<=?|max)$/.test(op) && !isNaN(n)) { max = n; any = true; if (!glued) i++; continue; }
    if (op === 'between' && !isNaN(n) && /^(and|to|-)$/i.test(words[i + 2] || '') && !isNaN(num(words[i + 3] || ''))) {
      min = n; max = num(words[i + 3]); any = true; i += 3; continue;
    }
    rest.push(words[i]);
  }
  return { any, min, max, rest };
}
function matches(t, words) {
  if (!words.length) return true;
  const size = sizeOf(words);
  if (size.any) {
    const a = Math.abs(t.amount);
    if (a < size.min || a > size.max) return false;
    words = size.rest;
  }
  const text = searchText(t), amt = Math.abs(t.amount).toFixed(2);
  return words.every(w => {
    const n = w.replace(/[$,]/g, '');
    if (/^\d+(\.\d{1,2})?$/.test(n) && (amt === Number(n).toFixed(2) || amt.startsWith(n))) return true;
    if (/^[\d.]+[km]$/i.test(n) && amt === num(n).toFixed(2)) return true; // "300k" is $300,000.00
    const q = squash(w);
    return (ALIASES[q] || [q]).some(a => text.includes(a));
  });
}
const searchWords = () => S.q.trim().split(/\s+/).filter(Boolean);
// While searching, look through every month unless "only this period" is ticked.
const searchAll = () => searchWords().length && !S.qPeriod;

function filtered() {
  const words = searchWords();
  const way = t => !S.dir || (S.dir === 'in' ? t.amount > 0 : t.amount < 0); // the Money in / Money out switch
  if (S.only) return S.data.transactions.filter(t => S.only.has(t.id) && way(t));
  const rows = S.data.transactions.filter(t => way(t) && (searchAll() || inPeriod(t)) && (!S.cat || t.category === S.cat) && (!S.acct || t.account === S.acct) && matches(t, words));
  // Searching by size lists the biggest first.
  return sizeOf(words).any ? rows.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)) : rows;
}

function renderTable() {
  $$('#dirpick button').forEach(b => {
    b.classList.toggle('on', b.dataset.dir === S.dir);
    b.onclick = () => { S.dir = b.dataset.dir; S.lim = 200; renderTable(); };
  });
  const rows = filtered();
  const shown = rows.slice(0, S.lim);
  const sum = rows.reduce((a, t) => a + t.amount, 0);
  const outSum = rows.filter(t => t.amount < 0).reduce((a, t) => a - t.amount, 0), inSum = rows.filter(t => t.amount > 0).reduce((a, t) => a + t.amount, 0);
  $('#txcount').innerHTML = searchWords().length && !S.only
    ? `<b>${rows.length.toLocaleString()} match${rows.length === 1 ? '' : 'es'} for “${esc(S.q.trim())}”</b>: ${esc(fmt0(outSum))} out, ${esc(fmt0(inSum))} in · ${searchAll() ? 'all months' : 'this period only'}
       <label class="qper"><input type="checkbox" id="qper" ${S.qPeriod ? 'checked' : ''}> only this period</label>
       ${can('write') && rows.length > shown.length || can('write') && rows.length > 1 ? `<button class="notebtn" id="selall">select all ${rows.length.toLocaleString()}</button>` : ''}<button class="notebtn" id="clearq">clear search</button>`
    : `${rows.length.toLocaleString()} shown, totalling ${esc(fmt(sum))}${S.cat ? ` in ${esc(S.cat)}` : ''}${S.only ? ` · only ${esc(S.onlyLabel)} <button class="notebtn" id="clearonly">show all</button>` : ''}`;
  $('#clearonly')?.addEventListener('click', () => { S.only = null; render(); });
  $('#qper')?.addEventListener('change', e => { S.qPeriod = e.target.checked; S.lim = 200; renderTable(); });
  $('#selall')?.addEventListener('click', () => { rows.forEach(t => S.sel.add(t.id)); renderTable(); });
  $('#clearq')?.addEventListener('click', () => setSearch(''));
  const dfmt = d => { const [y, m, dd] = d.split('-'); return `${MONTHS[+m - 1].slice(0, 3)} ${+dd}${S.period === 'all' || S.period.length === 4 ? ', ' + y : ''}`; };
  $('#tx tbody').innerHTML = shown.map(t => `<tr data-id="${esc(t.id)}">
    <td class="ck">${can('write') ? `<input type="checkbox" class="rowck" ${S.sel.has(t.id) ? 'checked' : ''} aria-label="Select">` : ''}</td>
    <td class="dt">${dfmt(t.date)}</td>
    <td class="desc">${esc(t.description)}<span class="meta">${esc(t.account)}${can('write') ? `<button class="notebtn">${t.note ? 'edit note' : 'add note'}</button><button class="notebtn attach">${t.files ? '' : 'attach receipt'}</button><button class="notebtn flipdir" title="The statement was read the wrong way round">${t.amount > 0 ? 'make it money out' : 'make it money in'}</button>` : ''}${t.files ? `<button class="notebtn files">${plural(t.files, 'file')}</button>` : ''}</span>${t.note ? `<span class="note">${esc(t.note)}</span>` : ''}</td>
    <td class="cat">${can('write') ? `<select class="catsel${t.category === 'Uncategorized' ? ' unc' : ''}" aria-label="Category">${catOptions(t.category)}</select>` : `<span class="catro${t.category === 'Uncategorized' ? ' unc' : ''}">${esc(t.category)}</span>`}${SRC[t.source] ? `<span class="src">by ${SRC[t.source]}</span>` : ''}${months.badge(t)}</td>
    ${amtCell(t.amount)}</tr>`).join('')
    || `<tr><td colspan="5" class="hint" style="padding:20px 8px">Nothing matches. Try another period or clear the filters.</td></tr>`;
  $('#more').hidden = rows.length <= S.lim;
  $('#more').textContent = `Show more (${(rows.length - S.lim).toLocaleString()} left)`;
  $('#ckall').checked = shown.length > 0 && shown.every(t => S.sel.has(t.id));
  renderBulk();
}

function renderBulk() {
  $('#bulk').hidden = !S.sel.size;
  $('#bulkn').textContent = `${S.sel.size} selected`;
}

const byId = id => S.data.transactions.find(t => t.id === id);
const snapshot = ids => ids.map(byId).filter(Boolean).map(t => ({ ...t }));
const undoRestore = rows => ({ label: 'Undo', run: async () => { await api(B('/transactions/restore'), { json: { rows } }); await load(); toast('Undone.'); } });

$('#tx').addEventListener('change', async e => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  const id = tr.dataset.id;
  if (e.target.classList.contains('rowck')) {
    e.target.checked ? S.sel.add(id) : S.sel.delete(id);
    renderBulk(); return;
  }
  if (e.target.classList.contains('catsel')) await fileTx(id, e.target.value);
});

$('#tx').addEventListener('click', async e => {
  if (e.target.matches('[data-wo]')) return months.explain(byId(e.target.closest('tr[data-id]').dataset.id), { ai: S.data.ai, reload: async () => { await load(); yearend.updateTab(); } });
  if (!e.target.classList.contains('notebtn')) return;
  const tr = e.target.closest('tr[data-id]'), t = byId(tr.dataset.id);
  if (e.target.classList.contains('files')) return documents.showForTransaction(t, load);
  if (e.target.classList.contains('attach')) return documents.pickFor(t, load);
  if (e.target.classList.contains('flipdir')) {
    e.target.disabled = true;
    try {
      await api(B(`/transactions/${encodeURIComponent(t.id)}`), { method: 'PATCH', json: { flip: true } });
      await load(); yearend.updateTab();
      toast(`${fmt(Math.abs(t.amount))} is now money ${t.amount > 0 ? 'out' : 'in'}${t.amount > 0 ? '. Pick what it was for in To review' : ''}. History → Undo puts it back.`);
    } catch (err) { toast(err.message); e.target.disabled = false; }
    return;
  }
  const td = tr.querySelector('.desc');
  td.querySelector('.note')?.remove();
  const inp = document.createElement('input');
  inp.value = t.note; inp.placeholder = 'Note, then Enter'; inp.setAttribute('aria-label', 'Note');
  inp.style.cssText = 'display:block;width:100%;margin-top:6px;min-height:36px';
  td.appendChild(inp); inp.focus();
  const save = async () => { inp.onblur = null; if (inp.value !== t.note) await api(B(`/transactions/${encodeURIComponent(t.id)}`), { method: 'PATCH', json: { note: inp.value } }); await load(); };
  inp.onkeydown = ev => { if (ev.key === 'Enter') save(); if (ev.key === 'Escape') { inp.onblur = null; renderTable(); } };
  inp.onblur = save;
});

$('#ckall').onchange = e => {
  filtered().slice(0, S.lim).forEach(t => e.target.checked ? S.sel.add(t.id) : S.sel.delete(t.id));
  renderTable();
};
$('#bulkclear').onclick = () => { S.sel.clear(); renderTable(); };
$('#bulkmove').onclick = async () => {
  const ids = [...S.sel], cat = $('#bulkcat').value, before = snapshot(ids);
  const r = await api(B('/transactions/bulk'), { json: { ids, category: cat } });
  S.sel.clear(); await load();
  const forget = async () => { for (const x of r.learned) await api(B(`/rules/${x.id}`), { method: 'DELETE' }); };
  toast(`Moved ${ids.length} to ${cat}.${r.learned.length ? ` Ledger will file ${r.learned.length === 1 ? `“${r.learned[0].pattern}”` : `these ${r.learned.length} places`} this way from now on${r.changed ? ` (${r.changed} more moved)` : ''}.` : ''}`,
    [...(r.learned.length ? [{ label: 'Just these', run: async () => { await forget(); await load(); toast('Done. Only these were moved.'); } }] : []),
      { label: 'Undo', run: async () => { await forget(); await api(B('/transactions/restore'), { json: { rows: before } }); await load(); toast('Undone.'); } }]);
};
$('#bulkdel').onclick = async () => {
  const ids = [...S.sel], before = snapshot(ids);
  await api(B('/transactions/bulk'), { json: { ids, remove: true } });
  S.sel.clear(); await load();
  toast(`Deleted ${ids.length} transaction${ids.length === 1 ? '' : 's'}.`, [undoRestore(before)]);
};

$('#period').onchange = e => { S.period = e.target.value; S.lim = 200; S.reviewMonth = ''; render(); };
function setSearch(q, jump) {
  S.q = q; S.lim = 200;
  $('#q').value = q; $('#topq').value = q;
  if (location.hash && location.hash !== '#overview') location.hash = '#overview';
  renderReview();
  renderTable();
  // Jump to what's left to sort, if any of it matches; otherwise to the full list.
  if (jump) (q && !$('#review').hidden && $('#review .rvgroup') ? $('#review') : $('#txsec')).scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('#q').oninput = e => setSearch(e.target.value);
let topTimer;
$('#topq').oninput = e => { clearTimeout(topTimer); topTimer = setTimeout(() => setSearch(e.target.value, true), 250); };
$('#topq').onkeydown = e => { if (e.key === 'Enter') { clearTimeout(topTimer); setSearch(e.target.value, true); } if (e.key === 'Escape') setSearch(''); };
// "/" jumps to the search bar, as on most sites.
addEventListener('keydown', e => { if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && !$('#dlg').open) { e.preventDefault(); $('#topq').focus(); } });
$('#fcat').onchange = e => { S.cat = e.target.value; S.lim = 200; renderBuckets(); renderTable(); };
$('#facct').onchange = e => { S.acct = e.target.value; S.lim = 200; renderTable(); };
$('#more').onclick = () => { S.lim += 300; renderTable(); };

$('#aisort').onclick = async () => {
  const b = $('#aisort');
  b.disabled = true; b.textContent = 'Claude is sorting…';
  try {
    const r = await api(B('/ai/sort'), { method: 'POST' });
    await load();
    toast(`Claude filed ${r.sorted} transaction${r.sorted === 1 ? '' : 's'} and saved ${r.rules} rule${r.rules === 1 ? '' : 's'} for next time. You can change any of them.`);
  } catch (e) { toast(e.message); renderFilters(); }
  finally { b.disabled = false; }
};

function renderAdmin() {
  const d = S.data;
  $('#imports').innerHTML = d.imports.map(i => `<li><span><b>${esc(i.account)}</b><span class="sub">${esc(i.filename)} · ${i.remaining} transaction${i.remaining === 1 ? '' : 's'}${i.first ? ` · ${esc(i.first)} to ${esc(i.last)}` : ''}${i.skipped ? ` · ${i.skipped} duplicate${i.skipped === 1 ? '' : 's'} skipped` : ''} ${balTag(i.check)}</span></span><button class="x" data-imp="${i.id}">Remove</button></li>`).join('')
    || '<li class="hint">No statements yet.</li>';
  $('#rulecat').innerHTML = catOptions(d.categories.find(c => c.kind === 'spend')?.name);
  $('#rules').innerHTML = d.rules.map(r => `<li><span><span class="pat">“${esc(r.pattern)}”</span> → ${esc(r.category)}<span class="sub">${r.origin === 'claude' ? 'Suggested by Claude' : r.origin === 'learned' ? 'Learned from your choices: suggests, you save' : 'Your rule: files by itself'}</span></span><button class="x" data-rule="${r.id}">Delete</button></li>`).join('')
    || '<li class="hint">No rules yet. Change a transaction\'s category and Ledger offers to make one.</li>';
  const fixed = ['Uncategorized', 'Transfers'];
  $('#catform').hidden = !can('settings');
  const kindLabel = { spend: '', income: 'income', transfer: 'not counted' };
  $('#cats').innerHTML = d.categories.map(c => `<span class="chip">${esc(c.name)}${kindLabel[c.kind] ? ` <small>${kindLabel[c.kind]}</small>` : ''}${fixed.includes(c.name) || !can('settings') ? '' : `<button data-cat="${esc(c.name)}" aria-label="Delete ${esc(c.name)}">×</button>`}</span>`).join('');
}

$('#imports').onclick = async e => {
  const id = e.target.dataset?.imp;
  if (!id) return;
  const imp = S.data.imports.find(i => String(i.id) === id);
  const before = S.data.transactions.filter(t => String(t.import_id) === id).map(t => ({ ...t, import_id: null }));
  await api(B('/imports/' + id), { method: 'DELETE' });
  await load();
  toast(`Removed ${imp.filename} and its ${before.length} transactions.`, [undoRestore(before)]);
};
$('#rules').onclick = async e => {
  const id = e.target.dataset?.rule;
  if (!id) return;
  const r = await api(B('/rules/' + id), { method: 'DELETE' });
  await load();
  toast(`Rule deleted. ${r.changed} transaction${r.changed === 1 ? '' : 's'} re-filed.`);
};
$('#cats').onclick = async e => {
  const name = e.target.dataset?.cat;
  if (!name) return;
  const n = S.data.transactions.filter(t => t.category === name).length;
  if (n && !e.target.dataset.armed) { e.target.dataset.armed = 1; e.target.textContent = `delete (${n} move to Uncategorized)?`; return; }
  await api(B('/categories/' + encodeURIComponent(name)), { method: 'DELETE' });
  if (S.cat === name) S.cat = '';
  await load();
  toast(`Deleted ${name}.`);
};
$('#ruleform').onsubmit = async e => {
  e.preventDefault();
  try {
    const r = await api(B('/rules'), { json: { pattern: $('#rulepat').value, category: $('#rulecat').value } });
    $('#rulepat').value = '';
    await load();
    toast(`Rule added. ${r.changed} transaction${r.changed === 1 ? '' : 's'} re-filed.`);
  } catch (err) { toast(err.message); }
};
$('#catform').onsubmit = async e => {
  e.preventDefault();
  try {
    await api(B('/categories'), { json: { name: $('#catname').value, kind: $('#catkind').value } });
    $('#catname').value = '';
    await load();
  } catch (err) { toast(err.message); }
};

// ---------- Import ----------
let pending = [];
const STATEMENT = /\.(csv|tsv|txt|ofx|qfx|qbo|pdf|xlsx|xls)$/i;
async function readFiles(all) {
  if (!can('write')) return toast('You have view-only access to this business.');
  // Photos, Word files and anything else that isn't a statement or report go to Receipts & files.
  const other = [...all].filter(f => !STATEMENT.test(f.name));
  const files = [...all].filter(f => STATEMENT.test(f.name));
  if (other.length) documents.upload(other, {}).then(() => load()).catch(e => toast(e.message));
  if (!files.length) return;
  // A whole year is often 12 to 50 files: read them a few at a time so one slow PDF
  // doesn't hold up the rest, and show how far along it is.
  const hasPdf = files.some(f => /\.pdf$/i.test(f.name));
  const batches = [];
  for (let i = 0; i < files.length;) {
    const n = /\.pdf$/i.test(files[i].name) ? 2 : 4;
    batches.push(files.slice(i, i + n)); i += n;
  }
  const read = [];
  let done = 0;
  const say = () => {
    S.busy = files.length === 1 ? `Reading ${files[0].name}${hasPdf && S.data.ai ? ' (Claude is reading the PDF, this can take a minute)' : ''}…`
      : `Reading ${Math.min(done + 1, files.length)} of ${files.length} files${hasPdf && S.data.ai ? ' (Claude reads the PDFs, a whole year can take a few minutes)' : ''}…`;
    renderDropSide();
  };
  say();
  try {
    for (const batch of batches) {
      const fd = new FormData();
      batch.forEach(f => fd.append('files', f));
      try {
        const r = await api(B('/preview'), { method: 'POST', body: fd });
        r.files.forEach((f, i) => read.push({ ...f, file: batch[i] }));
      } catch (e) {
        batch.forEach(f => read.push({ name: f.name, file: f, rows: [], error: `Couldn't read this file: ${e.message}` }));
      }
      done += batch.length; say();
    }
    pending = read.sort((a, b) => (a.rows[0]?.date || '9').localeCompare(b.rows[0]?.date || '9'));
    showImport();
  } finally { S.busy = ''; renderDropSide(); $('#file').value = ''; }
}

// Which column is which, for spreadsheets and reports. Each choice re-reads the file.
const FIELDS = [
  ['date', 'Date'], ['desc', 'Description / payee'], ['memo', 'Extra detail (optional)'],
  ['amount', 'Amount'], ['debit', 'Or: money out'], ['credit', 'Or: money in'], ['category', 'Category (optional)'],
];
function mappingHTML(f) {
  const opt = (sel, none) => `<option value="-1">${none}</option>` + f.columns.map((c, j) => `<option value="${j}"${sel === j ? ' selected' : ''}>${esc(c)}</option>`).join('');
  const m = f.map || {};
  const amountCol = [m.amount, m.debit, m.credit].find(x => x >= 0);
  return `<details class="mapping"${f.error || !f.rows.length || f.open ? ' open' : ''}><summary>${f.map ? `Columns: date from “${esc(f.columns[m.date] || '?')}”, amount from “${esc(f.columns[amountCol] || '?')}”${m.category >= 0 ? `, categories from “${esc(f.columns[m.category])}”` : ''}.` : 'Columns not recognized.'} Change</summary>
    <div class="mapgrid">${FIELDS.map(([k, label]) => `<label class="field">${label}<select data-k="${k}">${opt(m[k] ?? -1, k === 'date' || k === 'desc' ? 'Choose…' : 'None')}</select></label>`).join('')}
      <label class="field">Data starts on row<input type="number" min="1" data-k="start" value="${(f.start || 0) + 1}"></label></div>
    <div class="scroll"><table class="rawtable"><thead><tr>${f.columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
      <tbody>${f.sample.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  </details>`;
}

async function remap(i, el) {
  const f = pending[i];
  const map = { start: Math.max(0, (Number($('[data-k=start]', el).value) || 1) - 1) };
  $$('select[data-k]', el).forEach(s => { map[s.dataset.k] = Number(s.value); });
  const fd = new FormData();
  fd.append('files', f.file);
  fd.append('mapping', JSON.stringify(map));
  try {
    const r = await api(B('/preview'), { method: 'POST', body: fd });
    pending[i] = { ...r.files[0], file: f.file, account: f.account, open: true };
    showImport(true);
  } catch (e) { toast(e.message); }
}

// Starting balance + what was read = ending balance? Shown on each statement.
function balTag(c, long) {
  if (!c) return '';
  if (c.ok) return `<span class="baltag ok" title="Starts ${esc(fmt(c.begin))}, ends ${esc(fmt(c.end))}">✓ Matches the statement</span>`;
  return `<span class="baltag bad">Off by ${esc(fmt(c.off))}</span>${long ? `<div class="err">The statement goes from ${esc(fmt(c.begin))} to ${esc(fmt(c.end))}, a change of ${esc(fmt(c.change))}, but the lines read here add up to ${esc(fmt(c.read))}. Some lines are missing or were read wrong. Check the list before importing${S.data?.ai ? '' : ', or connect Claude, which reads statements more reliably'}.</div>` : ''}`;
}

function showImport(redraw) {
  const many = pending.length > 4;
  const draw = () => {
    $('#dlgfiles').innerHTML = pending.map((f, i) => {
      const rows = f.rows.map(r => ({ ...r, amount: f.flip ? -r.amount : r.amount }));
      const dates = rows.map(r => r.date).sort();
      const out = rows.filter(r => r.amount < 0).reduce((a, r) => a - r.amount, 0);
      const withCat = rows.filter(r => r.category);
      const matched = withCat.filter(r => r.matched);
      const unknown = [...new Set(withCat.filter(r => !r.matched).map(r => r.category))];
      const body = f.error ? `<div class="err">${esc(f.error)}</div>${f.textSample?.length ? `<details class="textsample"><summary>What Ledger read from this file</summary><p class="hint">If you copy this to whoever looks after Ledger, they can teach it this layout.</p><pre>${esc(f.textSample.join('\n'))}</pre></details>` : ''}` : `
        <div class="acct"><label for="acct${i}">Account</label><input id="acct${i}" class="acctin" value="${esc(f.account)}"></div>
        <label><input type="checkbox" class="flip" ${f.flip ? 'checked' : ''}> Flip signs (expenses are shown as positive numbers, as on most reports and card statements)</label>
        ${withCat.length ? `<div class="hint">${matched.length} of ${withCat.length} rows use the file's own category.${unknown.length ? ` Not one of your categories, so Ledger sorts these itself: ${unknown.slice(0, 6).map(esc).join(', ')}${unknown.length > 6 ? '…' : ''}.` : ''}</div>` : ''}
        <table>${rows.slice(0, 5).map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.description)}${r.matched ? ` <small class="hint">→ ${esc(r.matched)}</small>` : ''}</td><td>${fmt(r.amount)}</td></tr>`).join('')}</table>
        <div class="hint">${fmt0(out)} going out across this file. ${balTag(f.check)}</div>${f.check && !f.check.ok ? balTag(f.check, true).replace(/^<span[^>]*>[^<]*<\/span>/, '') : ''}`;
      const head = `${esc(f.name)}${many && f.check && !f.check.ok ? ' <b class="errtag">doesn\'t add up</b>' : ''} <span>${f.method ? esc(f.method) + ' · ' : ''}${f.quiet ? `no activity ${esc(f.info.from)} to ${esc(f.info.to)}: kept so that month counts as covered` : `${rows.length} transactions`}${dates.length ? ` · ${dates[0]} to ${dates[dates.length - 1]}` : ''}</span>`;
      // Many files: one line each, opened on click, so the dialog stays short.
      if (many) return `<details class="ifile" data-i="${i}"${f.error || !f.rows.length || f.open ? ' open' : ''}><summary class="h">${head}${f.error ? ' <b class="errtag">can\'t read</b>' : ''}</summary>${body}${f.columns ? mappingHTML(f) : ''}</details>`;
      return `<div class="ifile" data-i="${i}">
        <div class="h">${head}</div>
        ${body}
        ${f.columns ? mappingHTML(f) : ''}
      </div>`;
    }).join('');
    $('#dlgcover').innerHTML = months.uploadGrid(pending);
    const n = pending.filter(f => !f.error).reduce((a, f) => a + f.rows.length, 0);
    $('#dlgok').textContent = `Import ${n.toLocaleString()} transactions`;
    $('#dlgok').disabled = !n;
    $$('#dlgfiles .ifile').forEach(el => {
      const i = +el.dataset.i, f = pending[i];
      el.querySelector('.flip')?.addEventListener('change', e => { f.flip = e.target.checked; draw(); });
      el.querySelector('.acctin')?.addEventListener('input', e => { f.account = e.target.value; });
      el.querySelector('.acctin')?.addEventListener('change', () => { $('#dlgcover').innerHTML = months.uploadGrid(pending); });
      $$('.mapping [data-k]', el).forEach(c => c.addEventListener('change', () => remap(i, el)));
    });
  };
  draw();
  if (!redraw) $('#importdlg').showModal();
}

$('#importdlg').addEventListener('close', async () => {
  if ($('#importdlg').returnValue !== 'ok') return;
  const files = pending.filter(f => !f.error && (f.rows.length || f.quiet)).map(({ file, columns, sample, map, start, open, ...f }) => f);
  // The original files are kept for the accountant's package.
  const originals = pending.filter(f => !f.error && (f.rows.length || f.quiet) && f.file)
    .map(f => ({ file: f.file, account: f.account, year: f.rows.map(x => x.date).sort().pop()?.slice(0, 4) || f.info?.to?.slice(0, 4) }));
  pending = [];
  try {
    const r = await api(B('/import'), { json: { files } });
    keepStatements(originals, r.summary);
    const locked = r.summary.reduce((a, s) => a + (s.locked || 0), 0);
    const added = r.summary.reduce((a, s) => a + s.added, 0), skipped = r.summary.reduce((a, s) => a + s.skipped, 0), cleared = r.summary.reduce((a, s) => a + (s.cleared || 0), 0);
    // One month: open it. Several: open the year (or all time if it spans years), and the Month by month table shows each.
    const ms = [...new Set(files.flatMap(f => f.rows.map(x => x.date.slice(0, 7))))].sort();
    if (ms.length && added) S.period = ms.length === 1 ? ms[0] : ms[0].slice(0, 4) === ms[ms.length - 1].slice(0, 4) ? ms[0].slice(0, 4) : 'all';
    await load();
    yearend.updateTab();
    const todo = review.count(S.data);
    const ids = r.summary.map(s => s.importId).filter(Boolean);
    toast(`Imported ${added.toLocaleString()} transaction${added === 1 ? '' : 's'}${skipped ? `, skipped ${skipped} already here` : ''}${cleared ? `, and marked ${cleared} check${cleared === 1 ? '' : 's'} from the register as cleared` : ''}.${locked ? ` Left out ${locked} dated in a closed year.` : ''}${r.claude?.sorted ? ` Claude sorted ${r.claude.sorted}.` : ''} ${todo ? `${todo} to review, everything else is filed.` : 'Everything is filed.'}`, [
      ...(todo ? [{ label: 'Review', run: () => $('#review').scrollIntoView({ behavior: 'smooth' }) }] : []),
      ...(ids.length ? [{ label: 'Undo', run: async () => { for (const id of ids) await api(B('/imports/' + id), { method: 'DELETE' }); await load(); toast('Import undone.'); } }] : []),
    ], 15000);
  } catch (e) { toast(e.message); }
});

// Save the statement files themselves, one at a time, in the background.
async function keepStatements(originals, summary) {
  const done = new Set(summary.filter(s => s.added || s.skipped || s.cleared || s.importId).map(s => s.name));
  for (const o of originals.filter(o => done.has(o.file.name))) {
    const fd = new FormData();
    fd.append('account', o.account); fd.append('year', o.year || ''); fd.append('files', o.file);
    await api(B('/statements'), { method: 'POST', body: fd }).catch(() => {});
  }
}

history.init({ reload: async () => { if (ctx.book) await load(); route(); } });
$('#file').onchange = e => readFiles(e.target.files);
let dragDepth = 0;
window.addEventListener('dragenter', e => { if ([...e.dataTransfer.types].includes('Files') && can('write')) { dragDepth++; $('#overlay').hidden = false; $('#overlay div').textContent = location.hash === '#documents' ? 'Drop to save receipts & checks' : 'Drop statements, receipts or checks'; } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('#overlay').hidden = true; });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; $('#overlay').hidden = true;
  if (!ctx.book) return;
  if (location.hash === '#documents') { if (can('write')) documents.upload(e.dataTransfer.files, {}).then(load).catch(err => toast(err.message)); return; }
  if (location.hash && location.hash !== '#overview') location.hash = '#overview';
  readFiles(e.dataTransfer.files);
});

// ---------- Account ----------
$('#acctbtn').onclick = () => { const m = $('#acctmenu'); m.hidden = !m.hidden; $('#acctbtn').setAttribute('aria-expanded', String(!m.hidden)); };
document.addEventListener('click', e => { if (!e.target.closest('.acct')) { $('#acctmenu').hidden = true; $('#acctbtn').setAttribute('aria-expanded', 'false'); } });
$('#signout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); location.href = '/login'; };
$('#pwopen').onclick = () => { $('#acctmenu').hidden = true; $('#pwerr').textContent = ''; $('#pwform').reset(); $('#pwdlg').showModal(); };
$('#pwcancel').onclick = () => $('#pwdlg').close();
$('#pwform').onsubmit = async e => {
  e.preventDefault();
  try {
    await api('/api/auth/password', { json: { current: $('#pwcur').value, next: $('#pwnew').value } });
    $('#pwdlg').close();
    toast('Password changed. Other devices were signed out.');
  } catch (err) { $('#pwerr').textContent = err.message; }
};

// ---------- Add a transaction by hand ----------
$('#addtx').onclick = () => {
  $('#txform').reset();
  $('#txdate').value = today();
  $('#txcat').innerHTML = catOptions('', 'Let Ledger pick');
  $('#txerr').textContent = '';
  $('#txdlg').showModal();
};
$('#txdlg').querySelector('[data-close]').onclick = () => $('#txdlg').close();
$('#txform').onsubmit = async e => {
  e.preventDefault();
  const amt = Math.abs(Number($('#txamt').value)) * ($('#txdir').value === 'out' ? -1 : 1);
  try {
    const r = await api(B('/transactions'), { json: { date: $('#txdate').value, amount: amt, description: $('#txdesc').value, category: $('#txcat').value, account: $('#txacct').value, note: $('#txnote').value } });
    $('#txdlg').close();
    await load();
    toast(`Added, filed as ${r.category}.`);
  } catch (err) { $('#txerr').textContent = err.message; }
};
$('#txamt').oninput = e => { if (Number(e.target.value) < 0) $('#txdir').value = 'out'; };

// ---------- Businesses and sections ----------
const VIEWS = { checks, invoices, reports, yearend, cpa, budgets, documents, settings, admin: settings };

function renderSwitcher() {
  const books = ctx.me.books;
  $('#bookpick').innerHTML = books.map(b => `<option value="${b.id}"${b.id === ctx.book?.id ? ' selected' : ''}>${esc(b.name)}</option>`).join('') +
    '<option value="new">+ New business…</option>';
  const labels = { owner: 'Owner', manager: 'Manager', bookkeeper: 'Bookkeeper', viewer: 'View only' };
  $('#rolebadge').textContent = ctx.book ? `Your access: ${labels[ctx.role]}` : '';
  document.body.classList.toggle('ro', !can('write'));
  $('#admintab').hidden = !ctx.me.isAdmin;
}

async function openBook(id) {
  const pick = ctx.me.books.find(b => b.id === id) || ctx.me.books[0];
  ctx.book = pick || null;
  ctx.role = pick?.role || 'viewer';
  if (pick) localStorage.setItem('ledger.book', pick.id);
  S.period = ''; S.cat = ''; S.acct = ''; S.q = ''; S.qPeriod = false; S.sel.clear();
  $('#q').value = ''; $('#topq').value = '';
  renderSwitcher();
  if (ctx.book) await load();
  route();
  if (ctx.book) history.refresh();
}

export async function refreshMe(selectId) {
  ctx.me = await api('/api/me');
  $('#who').textContent = ctx.me.name || ctx.me.email;
  await openBook(selectId ?? ctx.book?.id ?? Number(localStorage.getItem('ledger.book')));
}

$('#bookpick').onchange = async e => {
  if (e.target.value !== 'new') return openBook(Number(e.target.value));
  e.target.value = ctx.book?.id ?? '';
  newBusiness();
};

export function newBusiness() {
  const el = dialog(`<h2>New business</h2>
    <p class="hint">Each business has its own transactions, categories, invoices and people. You'll be its owner.</p>
    <form id="nbform" class="dlgform">
      <label class="field">Name<input id="nbname" required maxlength="80" placeholder="e.g. BC Billing LLC"></label>
      <label class="field">Kind<select id="nbkind"><option value="business">Business (Schedule C categories)</option><option value="personal">Personal (household budget categories)</option></select></label>
      <div class="dlgfoot"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary">Create</button></div>
    </form>`);
  $('#nbname', el).focus();
  $('#nbform', el).onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/api/books', { json: { name: $('#nbname', el).value, kind: $('#nbkind', el).value } });
      closeDialog();
      await refreshMe(r.id);
      toast('Business created. Add people from “Business & people”.');
    } catch (err) { toast(err.message); }
  };
}

function route() {
  let [view, sub] = (location.hash || '#overview').slice(1).split('/');
  if (!ctx.book) view = 'none';
  if (view === 'admin' && !ctx.me.isAdmin) view = 'overview';
  if (!['overview', 'none', ...Object.keys(VIEWS)].includes(view)) view = 'overview';
  $$('.view').forEach(v => { v.hidden = v.dataset.view !== view; });
  $$('#tabs a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + view));
  document.body.classList.toggle('notov', view !== 'overview');
  if (view === 'none') {
    $('#noBooks').hidden = false;
    return;
  }
  $('#noBooks').hidden = true;
  if (ctx.book) yearend.updateTab();
  if (view === 'overview') {
    render();
    const spot = { accounts: '#suspect', months: '#monthsec' }[sub];
    if (spot) setTimeout(() => { const el = $(spot); if (el && !el.hidden) { el.scrollIntoView({ behavior: 'smooth', block: 'start' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2000); } }, 300);
    return;
  }
  const target = $(`#${view}View`);
  VIEWS[view].show(target, { view, sub, refreshMe, reload: load, data: () => S.data }).catch(e => { target.innerHTML = `<p class="err">${esc(e.message)}</p>`; });
}
window.addEventListener('hashchange', route);

document.body.insertAdjacentHTML('beforeend', `<section class="band empty" id="noBooks" hidden><h1>You're not part of any business yet</h1>
  <p>Ask the owner of a business to add you, or start your own.</p><button class="btn primary" id="nbstart">Start a business</button></section>`);
$('#nbstart').onclick = newBusiness;

refreshMe().catch(e => { document.body.insertAdjacentHTML('beforeend', `<p class="band err">Could not reach the Ledger server: ${esc(e.message)}</p>`); });

