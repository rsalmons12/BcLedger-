// "To review": the short list of things Ledger wasn't sure about, so nobody has to
// go through every transaction. Checks and Zelle/app payments to name, credit card
// payments to confirm (and match to the card statement), Claude's picks, and leftovers.
import { $, $$, esc, fmt, niceDate, api, toast, B, can } from './lib.js';
import * as contractors from './contractors.js';

const REVIEW = 'Checks & payments to review', CCP = 'Credit card payments', LARGE = 'Large items to sort';
const isCard = a => /\b(card|visa|amex|american express|mastercard|master card|discover|credit)\b/i.test(String(a || ''));
const checkNo = d => (String(d).match(/\b(?:check|chk|ck|cheque)\s*(?:no\.?|number|num|#)?\s*#?\s*0*(\d{1,10})\b/i) || [])[1] || null;
const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / 864e5;
const SHOW = 30;

// Payment from the bank ↔ the same payment on the card statement.
function matchCardPayments(list) {
  const bank = list.filter(t => !isCard(t.account) && t.amount < 0), card = list.filter(t => isCard(t.account) && t.amount > 0);
  const used = new Set(), match = new Map();
  for (const b of bank) {
    const c = card.find(c => !used.has(c.id) && Math.abs(c.amount + b.amount) < 0.005 && days(c.date, b.date) <= 10);
    if (c) { used.add(c.id); match.set(b.id, c); match.set(c.id, b); }
  }
  return match;
}

export function groups(data) {
  const tx = data.transactions;
  const cards = tx.filter(t => t.category === CCP);
  const match = matchCardPayments(cards);
  return {
    large: tx.filter(t => t.category === LARGE),
    pay: tx.filter(t => t.category === REVIEW),
    // A payment that shows on both the bank and the card statement is clearly right; only the rest need a look.
    card: cards.filter(t => t.source !== 'manual' && !match.has(t.id)),
    claude: tx.filter(t => t.source === 'claude' && t.category !== 'Uncategorized'),
    unc: tx.filter(t => t.category === 'Uncategorized'),
    match,
  };
}

export const count = data => { const g = groups(data); return g.large.length + g.pay.length + g.card.length + g.claude.length + g.unc.length; };

// el: the panel. opts: { data, catOptions, fileTx(id, cat), reload, showCategory(cat) }
export function render(el, opts) {
  const { search } = opts;
  // While searching, only the items to review that match.
  const data = search ? { ...opts.data, transactions: opts.data.transactions.filter(search.match) } : opts.data;
  const g = groups(data);
  const total = g.large.length + g.pay.length + g.card.length + g.claude.length + g.unc.length;
  const all = search ? count(opts.data) : total;
  el.hidden = !all;
  if (!all) return;
  if (!total) {
    el.innerHTML = `<div class="ph"><h2>To review</h2><span class="hint">Nothing to review matches “${esc(search.q)}”. ${all} item${all === 1 ? '' : 's'} left in all. <a href="#" id="rvclear">Show them</a></span></div>`;
    $('#rvclear', el).onclick = e => { e.preventDefault(); search.clear(); };
    return;
  }
  const edit = can('write');
  // Earlier named checks, to guess recurring ones (same amount → probably the same payee).
  const named = opts.data.transactions.filter(t => t.check_no && t.payee).sort((a, b) => b.date.localeCompare(a.date));
  const guess = t => named.find(n => Math.abs(n.amount - t.amount) < 0.005);
  const crew = data.contractors || [];
  // Your contractors first, then everyone a check has been written to.
  const payees = [...new Set([...crew.map(c => c.name), ...[...new Set(named.map(t => t.payee))].sort()])];
  const payBox = (t, cat, blank, holder = 'Pay to (optional)') => `<div class="rvcheck"><input class="rvpayee" list="rvpayees" placeholder="${holder}" aria-label="Pay to" value="${esc(contractors.find(crew, t.payee)?.name || t.payee || '')}">
            <select class="rvcat" aria-label="Category">${opts.catOptions(cat || '', blank)}</select>
            <button class="btn sm" data-act="paid">Save</button></div>`;
  const sel = (t, blank) => `<select class="rvcat" aria-label="Category">${opts.catOptions(blank ? '' : t.category, blank)}</select>`;
  const more = (list, cat) => list.length > SHOW ? `<p class="hint">${list.length - SHOW} more. ${cat ? `<a href="#" data-showcat="${esc(cat)}">See them all in the list below</a>` : ''}</p>` : '';

  const payRows = g.pay.slice(0, SHOW).map(t => {
    const no = checkNo(t.description), s = no && guess(t);
    return `<tr data-id="${esc(t.id)}" data-no="${esc(no || '')}">
      <td class="dt">${niceDate(t.date)}</td>
      <td>${no ? `<b>Check #${esc(no)}</b>` : esc(t.description)}<span class="meta">${esc(t.account)}${s ? ` · same amount as check #${esc(s.check_no)} to <b>${esc(s.payee)}</b>` : ''}</span></td>
      <td class="num amt">${fmt(t.amount)}</td>
      <td>${!edit ? '' : no
        ? `<div class="rvcheck"><input class="rvpayee" list="rvpayees" placeholder="Pay to" aria-label="Pay to" value="${esc(s?.payee || '')}">
            <select class="rvcat" aria-label="Category">${opts.catOptions(s?.category || '', 'Let Ledger pick')}</select>
            <button class="btn sm" data-act="name">Save</button></div>`
        : payBox(t, '', 'Pick a category')}</td></tr>`;
  }).join('');

  const cardRows = g.card.slice(0, SHOW).map(t => {
    const m = g.match.get(t.id);
    const status = m ? `<span class="ok">Matched with ${esc(m.account)}, ${niceDate(m.date)}</span>`
      : isCard(t.account) ? '<span class="hint">The bank side isn\'t uploaded yet</span>'
        : '<span class="warn">No card statement shows this payment. Upload it so the purchases on that card are counted.</span>';
    return `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td><td>${esc(t.description)}<span class="meta">${esc(t.account)} · ${status}</span></td>
      <td class="num amt${t.amount > 0 ? ' pos' : ''}">${fmt(t.amount)}</td><td>${edit ? sel(t) : ''}</td></tr>`;
  }).join('');

  const pickRows = (list, withPayee) => list.slice(0, SHOW).map(t => `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td>
    <td>${esc(t.description)}<span class="meta">${esc(t.account)}${t.payee ? ` · to <b>${esc(t.payee)}</b>` : ''}</span></td><td class="num amt${t.amount > 0 ? ' pos' : ''}">${fmt(t.amount)}</td>
    <td>${!edit ? esc(t.category) : withPayee && t.amount < 0 ? payBox(t, '', 'Pick a category') : sel(t, t.category === 'Uncategorized' ? 'Pick a category' : undefined)}</td></tr>`).join('');

  const known = t => t.guess && !['Uncategorized', REVIEW, LARGE].includes(t.guess) ? t.guess : null;
  const largeRows = g.large.slice(0, SHOW).map(t => `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td>
    <td>${esc(t.description)}<span class="meta">${esc(t.account)}${known(t) ? ` · Ledger's guess: <b>${esc(known(t))}</b>` : ''}</span></td>
    <td class="num amt">${fmt(t.amount)}</td>
    <td>${edit ? `${known(t) ? `<button class="btn sm rvyes" data-yes="${esc(known(t))}">Yes, ${esc(known(t))}</button>` : ''}
      ${payBox(t, '', known(t) ? 'Or pick another' : 'Pick a category', 'Pay to: who got it?')}` : ''}</td></tr>`).join('');
  const guessed = g.large.filter(known);

  const section = (key, title, sub, rows, list, extra = '') => list.length ? `
    <div class="rvgroup" data-g="${key}">
      <div class="rvhead"><h3>${title} <span class="n">${list.length}</span></h3>${extra}</div>
      <p class="hint">${sub}</p>
      <table class="rvtable"><tbody>${rows}</tbody></table>${more(list, key === 'claude' ? '' : list[0].category)}
    </div>` : '';

  el.innerHTML = `
    <div class="ph"><h2>To review</h2><span class="hint">${search ? `<b>${total} of ${all}</b> match “${esc(search.q)}”. <a href="#" id="rvclear">Show all ${all}</a>` : `${total} item${total === 1 ? '' : 's'} Ledger wasn't sure about. Everything else is already filed.`}</span></div>
    <datalist id="rvpayees">${payees.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    ${section('large', 'Large items to sort', 'Money out over $5,000. Type who it went to and pick a category. Counted as expenses until you sort them. Money you lent goes under Loans to others; equipment, vehicles and property usually get depreciated: tell your CPA about those.', largeRows, g.large,
      edit && guessed.length > 1 ? `<button class="btn sm ghost" data-allguess>Accept all ${guessed.length} guesses</button>` : '')}
    ${section('pay', 'Checks, Zelle &amp; app payments', 'Counted as expenses and on the 1099 list. Pick who it went to: your contractors are at the top of the list, and their kind of work fills in by itself. Ledger remembers each payee next time.', payRows, g.pay,
      `<button class="btn sm ghost" data-crew>${crew.length ? `Your contractors (${crew.length})` : 'Add your contractors'}</button>`)}
    ${section('card', 'Credit card payments', 'Paying off a card moves money between your own accounts, so it isn\'t an expense: the purchases on the card statement are.', cardRows, g.card,
      edit ? '<button class="btn sm ghost" data-confirm="card">Looks right</button>' : '')}
    ${section('claude', 'Sorted by Claude', 'Claude filed these. Change any that are wrong; Ledger learns from it.', pickRows(g.claude), g.claude,
      edit ? '<button class="btn sm ghost" data-confirm="claude">Looks right</button>' : '')}
    ${section('unc', 'Need a category', 'Pick one, and who it went to if you know. Ledger files everything else from the same place the same way, now and on future uploads.', pickRows(g.unc, true), g.unc)}`;

  $('#rvclear', el)?.addEventListener('click', e => { e.preventDefault(); search.clear(); });
  $('[data-crew]', el)?.addEventListener('click', () => contractors.open(data, opts.reload));
  // Picking one of your contractors fills in their kind of work.
  $$('.rvpayee', el).forEach(i => i.addEventListener('input', () => {
    const c = contractors.find(crew, i.value), s = $('.rvcat', i.closest('tr'));
    if (c?.category && [...s.options].some(o => o.value === c.category)) s.value = c.category;
  }));
  $$('[data-act="paid"]', el).forEach(b => b.onclick = async () => {
    const tr = b.closest('tr'), payee = $('.rvpayee', tr).value.trim(), category = $('.rvcat', tr).value;
    if (!category) { $('.rvcat', tr).focus(); return toast('Pick a category.'); }
    b.disabled = true;
    try {
      await api(B('/transactions/' + encodeURIComponent(tr.dataset.id)), { method: 'PATCH', json: { payee, category, ...(payee ? { learn: false } : {}) } });
      await opts.reload();
      toast(payee ? `Filed as ${category}, paid to ${payee}. Their next payment files itself.` : `Filed as ${category}.`);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  $$('.rvcat', el).forEach(s => s.onchange = () => {
    const tr = s.closest('tr');
    if (tr.dataset.no || $('.rvpayee', tr)) return; // payments save with their payee
    if (s.value) opts.fileTx(tr.dataset.id, s.value);
  });
  $$('[data-act="name"]', el).forEach(b => b.onclick = async () => {
    const tr = b.closest('tr'), t = data.transactions.find(x => x.id === tr.dataset.id);
    const payee = $('.rvpayee', tr).value.trim();
    if (!payee) { $('.rvpayee', tr).focus(); return toast('Type who the check was made out to.'); }
    b.disabled = true;
    try {
      const r = await api(B('/checks'), { json: { check_no: tr.dataset.no, date: t.date, payee, amount: -t.amount, category: $('.rvcat', tr).value, account: t.account } });
      await opts.reload();
      toast(`Check #${tr.dataset.no} to ${payee} filed as ${r.category}.`);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  $$('[data-yes]', el).forEach(b => b.onclick = () => opts.fileTx(b.closest('tr').dataset.id, b.dataset.yes));
  $('[data-allguess]', el)?.addEventListener('click', async () => {
    const by = new Map();
    for (const t of guessed) by.set(known(t), [...(by.get(known(t)) || []), t.id]);
    for (const [category, ids] of by) await api(B('/transactions/bulk'), { json: { ids, category } });
    await opts.reload();
    toast(`Filed ${guessed.length} large items as Ledger guessed.`);
  });
  $$('[data-confirm]', el).forEach(b => b.onclick = async () => {
    const ids = g[b.dataset.confirm].map(t => t.id);
    await api(B('/transactions/bulk'), { json: { ids, confirm: true } });
    await opts.reload();
    toast(`Confirmed ${ids.length}.`);
  });
  $$('[data-showcat]', el).forEach(a => a.onclick = e => { e.preventDefault(); opts.showCategory(a.dataset.showcat); });
}
