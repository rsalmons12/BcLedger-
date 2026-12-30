// Shared helpers for every screen.
export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
export const fmt = n => money.format(n);
export const fmt0 = n => money0.format(n);
// An amount cell that says plainly which way the money went: "Money in +$400.00" in green,
// "Money out −$400.00" otherwise.
export const amtCell = n => n > 0
  ? `<td class="num amt pos"><span class="dir in">Money in</span>+${fmt(n)}</td>`
  : `<td class="num amt neg"><span class="dir out">Money out</span>−${fmt(Math.abs(n))}</td>`;
export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (k, s) => { const [y, m] = k.split('-'); return (s ? MONTHS[+m - 1].slice(0, 3) : MONTHS[+m - 1]) + ' ' + y; };
export const niceDate = d => { if (!d) return ''; const [y, m, dd] = d.split('-'); return `${MONTHS[+m - 1].slice(0, 3)} ${+dd}, ${y}`; };
export const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;

// Who is signed in and which business is open.
export const ctx = { me: null, book: null, role: 'viewer' };
const LEVEL = { viewer: 1, bookkeeper: 2, manager: 3, owner: 4 };
const NEED = { read: 1, write: 2, settings: 3, owner: 4 };
export const can = action => (LEVEL[ctx.role] || 0) >= NEED[action];
export const B = (p = '') => `/api/b/${ctx.book?.id}${p}`;

export async function api(url, opts = {}) {
  const init = { ...opts, headers: { 'X-Ledger': '1' } };
  if (opts.json !== undefined) { init.method = init.method || 'POST'; init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.json); }
  const res = await fetch(url, init);
  let body = await res.json().catch(() => ({}));
  // A long job (Claude) answers "running" at once; ask for its result until it's done.
  if (res.status === 202 && body.job === 'running') return waitForJob(url, opts);
  if (res.status === 401 || body.mustChangePassword) { location.href = '/login'; throw new Error('Please sign in.'); }
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  // A change was recorded: the Undo button can take it back.
  if (body._change) dispatchEvent(new CustomEvent('ledger:change', { detail: body._change }));
  return body;
}

async function waitForJob(url, opts) {
  const m = url.match(/^(.*\/api\/b\/[^/]+)(\/[^?]*)/);
  const statusUrl = `${m[1]}/job?path=${encodeURIComponent(m[2])}`;
  for (let missed = 0; ;) {
    await new Promise(r => setTimeout(r, 3000));
    let s;
    try { const r = await fetch(statusUrl, { headers: { 'X-Ledger': '1' } }); if (r.status === 401) { location.href = '/login'; throw new Error('Please sign in.'); } s = await r.json(); missed = 0; }
    catch (e) { if (++missed > 20) throw new Error('Lost touch with the server. Claude may still be working: reload the page in a minute to see what it did.'); continue; }
    if (s.job === 'running') { dispatchEvent(new CustomEvent('ledger:job', { detail: { path: m[2], seconds: s.seconds, note: s.note || '' } })); continue; }
    if (s.job === 'gone') throw new Error('The server restarted while Claude was working. Reload the page to see what was done, then try again.');
    const body = s.body || {};
    if (s.status >= 400) throw new Error(body.error || `Request failed (${s.status})`);
    if (body._change) dispatchEvent(new CustomEvent('ledger:change', { detail: body._change }));
    return body;
  }
}

let toastTimer;
export function toast(msg, actions = [], ms = 9000) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>` + actions.map((a, i) => `<button data-i="${i}">${esc(a.label)}</button>`).join('');
  t.hidden = false;
  $$('button', t).forEach(b => b.onclick = async () => { t.hidden = true; try { await actions[+b.dataset.i].run(); } catch (e) { toast(e.message); } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// A general-purpose dialog: pass HTML, get the dialog body back.
export function dialog(html, { wide } = {}) {
  const d = $('#dlg');
  d.classList.toggle('wide', !!wide);
  $('#dlgbody').innerHTML = html;
  $$('[data-close]', d).forEach(b => b.onclick = () => d.close());
  if (!d.open) d.showModal();
  return $('#dlgbody');
}
export const closeDialog = () => $('#dlg').close();

// Run an async click handler with the button disabled; show errors as a toast.
export function busy(btn, fn, label) {
  return async (...args) => {
    const old = btn.textContent;
    btn.disabled = true;
    if (label) btn.textContent = label;
    try { await fn(...args); } catch (e) { toast(e.message); } finally { btn.disabled = false; if (label) btn.textContent = old; }
  };
}

export const catOptions = (cats, selected, blank) =>
  (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') + cats.map(c => `<option${c.name === selected ? ' selected' : ''}>${esc(c.name)}</option>`).join('');

// Opens the file chooser; resolves with the chosen File (or null).
export function pickFile(accept = '.csv,.xlsx,.tsv,.txt') {
  return new Promise(resolve => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = accept;
    inp.onchange = () => resolve(inp.files[0] || null);
    inp.click();
  });
}
export const SHEETS = '.csv,.xlsx,.tsv,.txt';
