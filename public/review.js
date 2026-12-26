// "To review": the short list of things Ledger wasn't sure about, so nobody has to
// go through every transaction. Checks and Zelle/app payments to name, credit card
// payments to confirm (and match to the card statement), Claude's picks, and leftovers.
import { $, $$, esc, fmt, niceDate, monthName, api, toast, B, can, amtCell } from './lib.js';
import * as contractors from './contractors.js';

const REVIEW = 'Checks & payments to review', CCP = 'Credit card payments', LARGE = 'Large items to sort';
const isCard = a => /\b(card|visa|amex|american express|mastercard|master card|discover|credit)\b/i.test(String(a || ''));
// Wording that means money came in (a deposit, an incoming wire): shown as out, it was read the wrong way.
const LOOKS_IN = /\b(deposit|incoming|wire in|wire from|credit|refund|transfer from)\b/i;
const NOT_OWN = /\b(cashier'?s?|official|teller|counter|certified|treasurer'?s?)\s+(check|chk|cheque)|\bmoney orders?\b|\b(check|checks|chk)\s+(order|orders|printing|print)\b|\breturned\b|\breturn(ed)? item\b|\bdeposited item\b|\bchargeback\b/i;
// Only your own numbered checks: a cashier's check, money order or returned item carries the bank's number.
const checkNo = d => NOT_OWN.test(String(d)) ? null : (String(d).match(/\b(?:check|chk|ck|cheque)\s*(?:no\.?|number|num|#)?\s*#?\s*0*(\d{1,10})\b/i) || [])[1] || null;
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
  // Ledger's suggestion from your earlier choices, waiting for your click (large items and payments show theirs in place).
  const suggested = t => t.guess && t.guess !== t.category && !['manual', 'final'].includes(t.source) && ![LARGE, REVIEW].includes(t.category);
  return {
    mine: tx.filter(suggested),
    large: tx.filter(t => t.category === LARGE),
    pay: tx.filter(t => t.category === REVIEW),
    // A payment that shows on both the bank and the card statement is clearly right; only the rest need a look.
    card: cards.filter(t => t.source !== 'manual' && !match.has(t.id)),
    claude: tx.filter(t => t.source === 'claude' && t.category !== 'Uncategorized' && !suggested(t)),
    unc: tx.filter(t => t.category === 'Uncategorized' && !suggested(t)),
    match,
  };
}

const size = g => g.mine.length + g.large.length + g.pay.length + g.card.length + g.claude.length + g.unc.length;
// Everything waiting in To review, each once.
const waiting = g => [...new Map([...g.mine, ...g.large, ...g.pay, ...g.card, ...g.claude, ...g.unc].map(t => [t.id, t])).values()];
export const count = data => { const g = groups(data); return g.mine.length + g.large.length + g.pay.length + g.card.length + g.claude.length + g.unc.length; };

// el: the panel. opts: { data, catOptions, fileTx(id, cat), reload, showCategory(cat) }
export function render(el, opts) {
  const { search } = opts;
  // While searching, only the items to review that match.
  const base = search ? { ...opts.data, transactions: opts.data.transactions.filter(search.match) } : opts.data;
  // A bubble per month with something to review: click October and only October's items show.
  const months = opts.months;
  const perMonth = new Map();
  for (const t of waiting(groups(base))) perMonth.set(t.date.slice(0, 7), (perMonth.get(t.date.slice(0, 7)) || 0) + 1);
  const month = months?.sel && months.sel !== 'all' ? months.sel : 'all';
  const data = month === 'all' ? base : { ...base, transactions: base.transactions.filter(t => t.date.startsWith(month)) };
  const g = groups(data);
  const total = size(g);
  const all = search ? count(opts.data) : size(groups(base));
  el.hidden = !all;
  if (!all) return;
  const keys = [...perMonth.keys()].sort().reverse();
  if (month !== 'all' && !perMonth.has(month)) keys.unshift(month); // a month just finished keeps its bubble, ticked
  const bubbles = months && (keys.length > 1 || month !== 'all') ? `<div class="rvmonths" role="group" aria-label="Month to review">
      <button type="button" class="mchip${month === 'all' ? ' on' : ''}" data-rvmonth="all">All months <span class="n">${size(groups(base))}</span></button>
      ${keys.map(m => `<button type="button" class="mchip${m === month ? ' on' : ''}${perMonth.has(m) ? '' : ' done'}" data-rvmonth="${m}">${esc(monthName(m, true))} <span class="n">${perMonth.get(m) || '✓'}</span></button>`).join('')}
    </div>` : '';
  const wireMonths = () => $$('[data-rvmonth]', el).forEach(b => b.onclick = () => months.pick(b.dataset.rvmonth));
  if (!total && !search) {
    el.innerHTML = `<div class="ph"><h2>To review</h2><span class="hint">${esc(monthName(month))} is done. Pick another month.</span></div>${bubbles}`;
    wireMonths();
    return;
  }
  if (!total) {
    el.innerHTML = `<div class="ph"><h2>To review</h2><span class="hint">Nothing to review matches “${esc(search.q)}”. ${all} item${all === 1 ? '' : 's'} left in all. <a href="#" id="rvclear">Show them</a></span></div>`;
    $('#rvclear', el).onclick = e => { e.preventDefault(); search.clear(); };
    return;
  }
  const edit = can('write');
  // Earlier payments with a name on them (checks and Zelle / app payments), newest first,
  // to guess who a new one went to: the same phone number or handle first, then the same amount.
  const named = opts.data.transactions.filter(t => t.payee && t.amount < 0).sort((a, b) => b.date.localeCompare(a.date));
  const guess = t => {
    const who = t.who && named.find(n => n.who === t.who);
    if (who) return { ...who, why: 'who' };
    const same = named.find(n => Math.abs(n.amount - t.amount) < 0.005);
    return same ? { ...same, why: 'amount' } : null;
  };
  const guessCat = s => s && ![REVIEW, LARGE, 'Uncategorized'].includes(s.category) ? s.category : '';
  const guessHint = s => !s ? '' : s.why === 'who' ? ` · paid to <b>${esc(s.payee)}</b> before`
    : ` · same amount as ${s.check_no ? `check #${esc(s.check_no)}` : `your ${niceDate(s.date)} payment`} to <b>${esc(s.payee)}</b>`;
  const crew = data.contractors || [];
  // Your contractors first, then everyone a check has been written to.
  const payees = [...new Set([...crew.map(c => c.name), ...[...new Set(named.map(t => t.payee))].sort()])];
  const payBox = (t, cat, blank, holder = 'Pay to (optional)', value = t.payee) => `<div class="rvcheck"><input class="rvpayee" list="rvpayees" placeholder="${holder}" aria-label="Pay to" value="${esc(contractors.find(crew, value)?.name || value || '')}">
            <select class="rvcat" aria-label="Category">${opts.catOptions(cat || '', blank)}</select>
            <button class="btn sm" data-act="paid">Save</button></div>`;
  const sel = (t, blank) => `<select class="rvcat" aria-label="Category">${opts.catOptions(blank ? '' : t.category, blank)}</select>`;
  const more = (list, cat) => list.length > SHOW ? `<p class="hint">${list.length - SHOW} more. ${cat ? `<a href="#" data-showcat="${esc(cat)}">See them all in the list below</a>` : ''}</p>` : '';

  const payRows = g.pay.slice(0, SHOW).map(t => {
    const no = checkNo(t.description), s = t.amount < 0 ? guess(t) : null;
    return `<tr data-id="${esc(t.id)}" data-no="${esc(no || '')}"${s ? ' data-guess="1"' : ''}>
      <td class="dt">${niceDate(t.date)}</td>
      <td>${no ? `<b>Check #${esc(no)}</b>` : esc(t.description)}<span class="meta">${esc(t.account)}${guessHint(s)}</span></td>
      ${amtCell(t.amount)}
      <td>${!edit ? '' : no
        ? `<div class="rvcheck"><input class="rvpayee" list="rvpayees" placeholder="Pay to" aria-label="Pay to" value="${esc(s?.payee || '')}">
            <select class="rvcat" aria-label="Category">${opts.catOptions(guessCat(s) || t.guess || '', 'Let Ledger pick')}</select>
            <button class="btn sm" data-act="name">Save</button></div>`
        : t.amount > 0 ? sel(t, 'Pick a category') : payBox(t, guessCat(s) || t.guess || '', 'Pick a category', 'Pay to (optional)', s?.payee || t.payee)}</td></tr>`;
  }).join('');

  const suggested = g.pay.slice(0, SHOW).filter(t => t.amount < 0 && guess(t)).length;

  const cardRows = g.card.slice(0, SHOW).map(t => {
    const m = g.match.get(t.id);
    const status = m ? `<span class="ok">Matched with ${esc(m.account)}, ${niceDate(m.date)}</span>`
      : isCard(t.account) ? '<span class="hint">The bank side isn\'t uploaded yet</span>'
        : '<span class="warn">No card statement shows this payment. Upload it so the purchases on that card are counted.</span>';
    return `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td><td>${esc(t.description)}<span class="meta">${esc(t.account)} · ${status}</span></td>
      ${amtCell(t.amount)}<td>${edit ? sel(t) : ''}</td></tr>`;
  }).join('');

  const pickRows = (list, withPayee) => list.slice(0, SHOW).map(t => `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td>
    <td>${esc(t.description)}<span class="meta">${esc(t.account)}${t.payee ? ` · to <b>${esc(t.payee)}</b>` : ''}</span></td>${amtCell(t.amount)}
    <td>${!edit ? esc(t.category) : withPayee && t.amount < 0 ? payBox(t, '', 'Pick a category') : sel(t, t.category === 'Uncategorized' ? 'Pick a category' : undefined)}</td></tr>`).join('');

  // Suggested from your choices: pre-filled, saved only when you click.
  const mineRows = g.mine.slice(0, SHOW).map(t => `<tr data-id="${esc(t.id)}" data-hold="1"><td class="dt">${niceDate(t.date)}</td>
    <td>${esc(t.description)}<span class="meta">${esc(t.account)} · now in ${esc(t.category)} · Ledger suggests <b>${esc(t.guess)}</b></span></td>
    ${amtCell(t.amount)}
    <td>${edit ? `<div class="rvcheck"><select class="rvcat" aria-label="Category">${opts.catOptions(t.guess)}</select>
      <button class="btn sm" data-act="keep">Save</button></div>` : esc(t.guess)}</td></tr>`).join('');

  const known = t => t.guess && !['Uncategorized', REVIEW, LARGE].includes(t.guess) ? t.guess : null;
  const largeRows = g.large.slice(0, SHOW).map(t => `<tr data-id="${esc(t.id)}"><td class="dt">${niceDate(t.date)}</td>
    <td>${esc(t.description)}<span class="meta">${esc(t.account)}${known(t) ? ` · Ledger's guess: <b>${esc(known(t))}</b>` : ''}${edit ? ` · <a href="#" data-flip>${LOOKS_IN.test(t.description) ? '<b>This is money in, not out</b>' : 'Wrong way? It’s money in'}</a>` : ''}</span></td>
    ${amtCell(t.amount)}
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
    <div class="ph"><h2>To review</h2><span class="hint">${search ? `<b>${total} of ${all}</b> match “${esc(search.q)}”. <a href="#" id="rvclear">Show all ${all}</a>` : `${total} item${total === 1 ? '' : 's'} Ledger wasn't sure about${month === 'all' ? '' : ` in ${esc(monthName(month))}`}. Everything else is already filed.`}</span></div>
    ${bubbles}
    <datalist id="rvpayees">${payees.map(p => `<option value="${esc(p)}">`).join('')}</datalist>
    ${section('mine', 'Suggested from your choices', 'You filed something like these before, so Ledger filled in the same category. Nothing is saved until you click Save. Change the category first if it doesn&#39;t fit.', mineRows, g.mine,
      edit && g.mine.length > 1 ? `<button class="btn sm" data-allmine>Save all ${g.mine.length} as suggested</button>` : '')}
    ${section('large', 'Large items to sort', 'Money out over $5,000. Type who it went to and pick a category. Counted as expenses until you sort them. Money you lent goes under Loans to others; equipment, vehicles and property usually get depreciated: tell your CPA about those.', largeRows, g.large,
      edit && guessed.length > 1 ? `<button class="btn sm ghost" data-allguess>Accept all ${guessed.length} guesses</button>` : '')}
    ${section('pay', 'Checks, Zelle &amp; app payments', 'Counted as expenses and on the 1099 list. Pick who it went to: your contractors are at the top of the list, and their kind of work fills in by itself. Ledger remembers each payee next time.', payRows, g.pay,
      `${edit && suggested > 1 ? `<button class="btn sm" data-allpay>Save all ${suggested} suggestions</button> ` : ''}<button class="btn sm ghost" data-crew>${crew.length ? `Your contractors (${crew.length})` : 'Add your contractors'}</button>`)}
    ${section('card', 'Credit card payments', 'Paying off a card moves money between your own accounts, so it isn\'t an expense: the purchases on the card statement are.', cardRows, g.card,
      edit ? '<button class="btn sm ghost" data-confirm="card">Looks right</button>' : '')}
    ${section('claude', 'Sorted by Claude', 'Claude filed these. Change any that are wrong; Ledger learns from it.', pickRows(g.claude), g.claude,
      edit ? '<button class="btn sm ghost" data-confirm="claude">Looks right</button>' : '')}
    ${section('unc', 'Need a category', 'Pick one, and who it went to if you know. Ledger then fills in the same category on the others from that place, now and on future uploads, for you to save.', pickRows(g.unc, true), g.unc)}`;

  $('#rvclear', el)?.addEventListener('click', e => { e.preventDefault(); search.clear(); });
  if (months) wireMonths();
  $('[data-crew]', el)?.addEventListener('click', () => contractors.open(data, opts.reload));
  // Picking one of your contractors fills in their kind of work.
  $$('.rvpayee', el).forEach(i => i.addEventListener('input', () => {
    const c = contractors.find(crew, i.value), s = $('.rvcat', i.closest('tr'));
    if (c?.category && [...s.options].some(o => o.value === c.category)) s.value = c.category;
  }));
  // A line read the wrong way round: switch it between money in and money out.
  $$('[data-flip]', el).forEach(a => a.onclick = async e => {
    e.preventDefault();
    const tr = a.closest('tr');
    try {
      const r = await api(B('/transactions/' + encodeURIComponent(tr.dataset.id)), { method: 'PATCH', json: { flip: true } });
      await opts.reload();
      toast(r.amount > 0 ? `Switched to money in${r.category ? `, now in ${r.category}` : ''}. Undo is in History.` : 'Switched to money out. Undo is in History.');
    } catch (err) { toast(err.message); }
  });
  // Saving one row, without reloading (so several can be saved at once).
  const savePaid = (tr, payee, category) => api(B('/transactions/' + encodeURIComponent(tr.dataset.id)), { method: 'PATCH', json: { payee, category, ...(payee ? { learn: false } : {}) } });
  const saveCheck = (tr, payee) => {
    const t = data.transactions.find(x => x.id === tr.dataset.id);
    return api(B('/checks'), { json: { check_no: tr.dataset.no, date: t.date, payee, amount: -t.amount, category: $('.rvcat', tr).value, account: t.account } });
  };
  $$('[data-act="paid"]', el).forEach(b => b.onclick = async () => {
    const tr = b.closest('tr'), payee = $('.rvpayee', tr).value.trim(), category = $('.rvcat', tr).value;
    if (!category) { $('.rvcat', tr).focus(); return toast('Pick a category.'); }
    b.disabled = true;
    try {
      await savePaid(tr, payee, category);
      await opts.reload();
      toast(!payee ? `Filed as ${category}.` : `Paid to ${payee}, filed as ${category}. Their other payments now show ${payee} filled in, ready to save.`);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  // Accept every suggested payee in the list in one go.
  $('[data-allpay]', el)?.addEventListener('click', async e => {
    e.target.disabled = true;
    let done = 0, skipped = 0;
    for (const tr of $$('.rvgroup[data-g="pay"] tr[data-guess]', el)) {
      if (!tr.isConnected) continue;
      const payee = $('.rvpayee', tr)?.value.trim(), category = $('.rvcat', tr)?.value;
      if (!payee || (!tr.dataset.no && !category)) { skipped++; continue; }
      try { await (tr.dataset.no ? saveCheck(tr, payee) : savePaid(tr, payee, category)); done++; } catch { skipped++; }
    }
    await opts.reload();
    toast(`Saved ${done} payment${done === 1 ? '' : 's'}${skipped ? `. ${skipped} still need a look` : ''}.`);
  });
  $$('.rvcat', el).forEach(s => s.onchange = () => {
    const tr = s.closest('tr');
    if (tr.dataset.no || tr.dataset.hold || $('.rvpayee', tr)) return; // payments and suggestions save with their button
    if (s.value) opts.fileTx(tr.dataset.id, s.value);
  });
  $$('[data-act="name"]', el).forEach(b => b.onclick = async () => {
    const tr = b.closest('tr');
    const payee = $('.rvpayee', tr).value.trim();
    if (!payee) { $('.rvpayee', tr).focus(); return toast('Type who the check was made out to.'); }
    b.disabled = true;
    try {
      const r = await saveCheck(tr, payee);
      await opts.reload();
      toast(`Check #${tr.dataset.no} to ${payee} filed as ${r.category}.`);
    } catch (e) { toast(e.message); b.disabled = false; }
  });
  $$('[data-act="keep"]', el).forEach(b => b.onclick = () => { b.disabled = true; opts.fileTx(b.closest('tr').dataset.id, $('.rvcat', b.closest('tr')).value); });
  $('[data-allmine]', el)?.addEventListener('click', async e => {
    e.target.disabled = true;
    const by = new Map();
    for (const t of g.mine) by.set(t.guess, [...(by.get(t.guess) || []), t.id]);
    for (const [category, ids] of by) await api(B('/transactions/bulk'), { json: { ids, category } });
    await opts.reload();
    toast(`Saved ${g.mine.length} as suggested.`);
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
