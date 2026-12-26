// Lines that are probably not real transactions, so the totals can be trusted:
// - no words at all ("12,345.67 07/10"): balance tables or merged check rows from a PDF;
// - the same line in two accounts: one statement imported twice under different account names.
import { esc, fmt0, fmt } from './lib.js';
import { diagnose, isCard } from './gap.js';

const words = d => /[a-z]{2,}/i.test(d.replace(/\b(check|chk)\b/gi, ''));
const norm = d => d.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function find(transactions, imports = []) {
  const okImp = new Set(imports.filter(i => i.check?.ok).map(i => i.id));
  const junk = transactions.filter(t => !words(t.description) && !/^(check|chk)\s*#?\s*\d+$/i.test(t.description.trim()));
  const perAcct = {};
  for (const t of transactions) perAcct[t.account] = (perAcct[t.account] || 0) + 1;
  const groups = new Map();
  for (const t of transactions) {
    const k = `${t.date}|${t.amount.toFixed(2)}|${norm(t.description)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const junkIds = new Set(junk.map(t => t.id));
  const dups = [];
  for (const list of groups.values()) {
    const accounts = [...new Set(list.map(t => t.account))];
    if (accounts.length < 2) continue;
    // Keep the copy from a statement that adds up, then a properly named account, then the one with the most lines.
    const rank = t => [okImp.has(t.import_id) ? 0 : 1, unclear(t.account) ? 1 : 0, -perAcct[t.account]];
    const cmp = (a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.account.localeCompare(b.account); };
    const keep = [...list].sort(cmp)[0].account;
    for (const t of list) if (t.account !== keep && !junkIds.has(t.id)) dups.push(t);
  }
  return { junk, dups };
}

// Account names made from a file name ("11/2026eStmt") rather than a real account.
const FILLER = /\b(e?stmts?|e?statements?|exports?|downloads?|transactions?|activity|history|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/gi;
export const unclear = a => a !== 'Bank account' && (/\b\d{1,2}[/-]\d{2,4}\b/.test(a) || !/[a-z]{2,}/i.test(a.replace(/(\d)([a-z])/gi, '$1 $2').replace(FILLER, ' ').replace(/[^a-z]+/gi, ' ')));

const sums = list => ({ inn: list.filter(t => t.amount > 0).reduce((s, t) => s + t.amount, 0), out: list.filter(t => t.amount < 0).reduce((s, t) => s - t.amount, 0) });

export function render(el, { transactions, imports = [], canWrite, show, remove, fix, rename, renameAll, flip }) {
  const { junk, dups } = find(transactions, imports);
  const off = imports.filter(i => i.check && !i.check.ok);
  const byImport = {};
  for (const t of transactions) if (t.import_id != null) (byImport[t.import_id] ??= []).push(t);
  const gaps = off.map(i => diagnose(i.check, byImport[i.id] || [], { card: isCard(i.account) }));
  const way = t => (t.amount < 0 ? 'money out' : 'money in');
  const line = t => `<span class="gline">${esc(t.date)} · ${esc(t.payee || t.description)} · ${esc(fmt(t.amount))}</span>`;
  const gapItem = (i, n) => {
    const c = i.check, g = gaps[n], when = i.period_from ? `${i.period_from} to ${i.period_to}` : i.first ? `${String(i.first).slice(0, 10)} to ${String(i.last).slice(0, 10)}` : '';
    const fixes = [
      ...g.flip.map((pair, k) => `<li>${pair.length === 1 ? 'Most likely this line is the wrong way round' : 'Most likely these two are the wrong way round'}: ${pair.map(t => `${line(t)} (now ${way(t)})`).join(' and ')}.
        Switching ${pair.length === 1 ? 'it' : 'them'} makes the statement add up.${canWrite ? ` <button class="btn sm" data-gflip="${n}.${k}">Switch ${pair.length === 1 ? 'it' : 'both'}</button>` : ''}</li>`),
      ...g.extra.map((t, k) => `<li>This line is exactly the gap, so it may be counted twice or belong to another statement: ${line(t)}.${canWrite ? ` <button class="btn sm ghost" data-gextra="${n}.${k}">Remove it</button>` : ''}</li>`),
    ];
    return `<li><b>${esc(i.account)}</b> · ${esc(i.filename)}${when ? ` · ${esc(when)}` : ''}
      <div class="gnums">Statement: ${esc(fmt(c.begin))} → ${esc(fmt(c.end))}, a change of ${esc(fmt(c.change))}. Ledger’s lines: ${esc(fmt(c.read))}. <b>Off by ${esc(fmt(g.off))}.</b>
        <button class="notebtn" data-gshow="${n}">show its lines</button></div>
      ${fixes.length ? `<ul>${fixes.join('')}</ul>` : `<ul><li>No single line explains it. A ${g.missing > 0 ? 'deposit or credit' : 'payment or charge'} of <b>${esc(fmt(Math.abs(g.missing)))}</b> may be missing: compare the statement with its lines, and add it with <b>Add transaction</b>.
        If every line is there, check the two balances above against the statement: one may have been read wrong.</li></ul>`}</li>`;
  };
  const per = {};
  for (const t of transactions) per[t.account] = (per[t.account] || 0) + 1;
  const vague = Object.keys(per).filter(unclear);
  // The account number the statements show, and an account already using it.
  const last4 = {}, named4 = {};
  for (const i of imports) if (i.acct_last4) { (last4[i.account] ??= new Set()).add(i.acct_last4); if (!unclear(i.account)) named4[i.acct_last4] ??= i.account; }
  const shown = a => last4[a]?.size === 1 ? [...last4[a]][0] : null;
  const target = a => shown(a) ? named4[shown(a)] || `Account ending ${shown(a)}` : null;
  const allSame = vague.length > 1 && vague.every(a => target(a) && target(a) === target(vague[0]));
  const good = Object.keys(per).filter(a => !unclear(a)).sort((a, b) => per[b] - per[a]);
  if (!junk.length && !dups.length && !off.length && !vague.length) { el.hidden = true; return; }
  const j = sums(junk), d = sums(dups);
  const dupAccts = [...new Set(dups.map(t => t.account))];
  el.hidden = false;
  el.innerHTML = `<div class="panel suspect">
    <div class="ph"><h2>${junk.length || dups.length || off.length ? 'These totals may be off' : vague.length > 1 ? 'Statements to put in an account' : 'One account to sort out'}</h2>${canWrite && (junk.length || dups.length || off.length) ? '<button class="btn" id="fixall">Fix my books</button>' : ''}</div>
    ${canWrite && (junk.length || dups.length || off.length) ? `<p class="hint fixwhat"><b>Fix my books</b> reads the statements Ledger kept again, splits checks run together on one line into one check each, and removes balance lines and lines imported twice. You can undo it.</p>` : ''}
    ${junk.length ? `<div class="sline"><p><b>${junk.length.toLocaleString()} line${junk.length === 1 ? '' : 's'} with no words in the description</b> (${fmt0(j.inn)} in, ${fmt0(j.out)} out).
      These are usually balances from a statement's "daily balance" table, or several checks run together, read from a PDF as if they were transactions.</p>
      <span class="btns"><button class="btn sm ghost" data-show="junk">Show them</button>${canWrite ? '<button class="btn sm" data-rm="junk">Remove them</button>' : ''}</span></div>` : ''}
    ${dups.length ? `<div class="sline"><p><b>${dups.length.toLocaleString()} line${dups.length === 1 ? '' : 's'} also in another account</b> (${fmt0(d.inn)} in, ${fmt0(d.out)} out), in ${dupAccts.slice(0, 4).map(a => `“${esc(a)}”`).join(', ')}${dupAccts.length > 4 ? '…' : ''}.
      Same date, amount and description: most likely the same statement imported twice under different account names.</p>
      <span class="btns"><button class="btn sm ghost" data-show="dups">Show them</button>${canWrite ? '<button class="btn sm" data-rm="dups">Remove the repeats</button>' : ''}</span></div>` : ''}
    ${off.length ? `<div class="sline gaps"><p><b>${off.length} statement${off.length === 1 ? '' : 's'} ${off.length === 1 ? 'doesn’t' : 'don’t'} add up</b>: the starting balance plus the lines Ledger has doesn’t equal the ending balance.
      Here is each one, with the line Ledger thinks is causing it. Compare with the statement before you click; every fix can be undone.</p>
      <ol class="gaplist">${off.map((i, n) => gapItem(i, n)).join('')}</ol></div>` : ''}
    ${vague.length ? `<div class="sline vague"><p><b>${vague.length === 1 ? 'A statement is' : `${vague.length} statements are`} saved under a date or file name instead of an account</b>
      (${vague.map(a => `“${esc(a)}”`).join(', ')}). Ledger treats each as a separate bank account, so it reports months as missing when they aren’t.
      Say which account ${vague.length === 1 ? 'it is' : 'they are'}, and Ledger moves the lines there (lines already in that account aren’t doubled).</p>
      ${canWrite && vague.length > 1 ? `<div class="renames allren"><label class="ren"><span><b>All ${vague.length} into one account</b> <small>${vague.reduce((s, a) => s + per[a], 0)} lines</small></span>
        <input list="goodaccts" id="renall" placeholder="e.g. Business Checking" value="${esc(allSame ? target(vague[0]) : good[0] || '')}"><button class="btn sm" id="renallbtn">Move all</button></label></div>
        <p class="hint">Or one at a time, if they’re from different accounts:</p>` : ''}
      ${canWrite ? `<datalist id="goodaccts">${good.map(a => `<option value="${esc(a)}">`).join('')}</datalist>
      <div class="renames">${vague.map((a, i) => `<label class="ren"><span>“${esc(a)}” <small>${per[a]} line${per[a] === 1 ? '' : 's'}${shown(a) ? ` · the statement shows account ending ${esc(shown(a))}` : ''}</small></span>
        <input list="goodaccts" data-from="${i}" placeholder="e.g. Business Checking" value="${esc(target(a) || good[0] || '')}"><button class="btn sm" data-ren="${i}">Move</button></label>`).join('')}</div>` : ''}</div>` : ''}
    ${junk.length || dups.length ? `<p class="hint">Removing can be undone.</p>` : ''}
  </div>`;
  const pick = k => (k === 'junk' ? junk : dups);
  // Each statement that doesn't add up: the fixes its gap points to.
  el.querySelectorAll('[data-gflip]').forEach(b => b.onclick = () => { const [n, k] = b.dataset.gflip.split('.'); flip?.(gaps[n].flip[k]); });
  el.querySelectorAll('[data-gextra]').forEach(b => b.onclick = () => { const [n, k] = b.dataset.gextra.split('.'); remove([gaps[n].extra[k]]); });
  el.querySelectorAll('[data-gshow]').forEach(b => b.onclick = () => { const i = off[b.dataset.gshow]; show(byImport[i.id] || [], `lines from ${i.filename}`); });
  el.querySelectorAll('[data-show]').forEach(b => b.onclick = () => show(pick(b.dataset.show), b.dataset.show === 'junk' ? 'lines with no words' : 'lines also in another account'));
  el.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => remove(pick(b.dataset.rm)));
  const fb = el.querySelector('#fixall');
  if (fb) fb.onclick = async () => { fb.disabled = true; fb.textContent = 'Fixing… (reading statements can take a minute)'; try { await fix(); } finally { fb.disabled = false; fb.textContent = 'Fix my books'; } };
  el.querySelector('#renallbtn')?.addEventListener('click', () => {
    const to = el.querySelector('#renall').value.trim();
    if (!to) { el.querySelector('#renall').focus(); return; }
    renameAll(vague, to);
  });
  el.querySelectorAll('[data-ren]').forEach(b => b.onclick = () => {
    const to = el.querySelector(`[data-from="${b.dataset.ren}"]`).value.trim();
    if (to) rename(vague[b.dataset.ren], to);
  });
}
