// Lines that are probably not real transactions, so the totals can be trusted:
// - no words at all ("12,345.67 07/10"): balance tables or merged check rows from a PDF;
// - the same line in two accounts: one statement imported twice under different account names.
import { esc, fmt0 } from './lib.js';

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

export function render(el, { transactions, imports = [], canWrite, show, remove, fix, rename }) {
  const { junk, dups } = find(transactions, imports);
  const off = imports.filter(i => i.check && !i.check.ok);
  const per = {};
  for (const t of transactions) per[t.account] = (per[t.account] || 0) + 1;
  const vague = Object.keys(per).filter(unclear);
  const good = Object.keys(per).filter(a => !unclear(a)).sort((a, b) => per[b] - per[a]);
  if (!junk.length && !dups.length && !off.length && !vague.length) { el.hidden = true; return; }
  const j = sums(junk), d = sums(dups);
  const dupAccts = [...new Set(dups.map(t => t.account))];
  el.hidden = false;
  el.innerHTML = `<div class="panel suspect">
    <div class="ph"><h2>${junk.length || dups.length || off.length ? 'These totals may be off' : 'One account to sort out'}</h2>${canWrite && (junk.length || dups.length || off.length) ? '<button class="btn" id="fixall">Fix my books</button>' : ''}</div>
    ${canWrite && (junk.length || dups.length || off.length) ? `<p class="hint fixwhat"><b>Fix my books</b> reads the statements Ledger kept again, splits checks run together on one line into one check each, and removes balance lines and lines imported twice. You can undo it.</p>` : ''}
    ${junk.length ? `<div class="sline"><p><b>${junk.length.toLocaleString()} line${junk.length === 1 ? '' : 's'} with no words in the description</b> (${fmt0(j.inn)} in, ${fmt0(j.out)} out).
      These are usually balances from a statement's "daily balance" table, or several checks run together, read from a PDF as if they were transactions.</p>
      <span class="btns"><button class="btn sm ghost" data-show="junk">Show them</button>${canWrite ? '<button class="btn sm" data-rm="junk">Remove them</button>' : ''}</span></div>` : ''}
    ${dups.length ? `<div class="sline"><p><b>${dups.length.toLocaleString()} line${dups.length === 1 ? '' : 's'} also in another account</b> (${fmt0(d.inn)} in, ${fmt0(d.out)} out), in ${dupAccts.slice(0, 4).map(a => `“${esc(a)}”`).join(', ')}${dupAccts.length > 4 ? '…' : ''}.
      Same date, amount and description: most likely the same statement imported twice under different account names.</p>
      <span class="btns"><button class="btn sm ghost" data-show="dups">Show them</button>${canWrite ? '<button class="btn sm" data-rm="dups">Remove the repeats</button>' : ''}</span></div>` : ''}
    ${off.length ? `<div class="sline"><p><b>${off.length} statement${off.length === 1 ? '' : 's'} ${off.length === 1 ? 'doesn’t' : 'don’t'} add up</b>: starting balance plus the lines read here doesn’t equal the ending balance.
      ${off.slice(0, 6).map(i => `<br>${esc(i.account)} · ${esc(i.filename)}: off by ${fmt0(i.check.off)}`).join('')}${off.length > 6 ? '<br>…' : ''}</p></div>` : ''}
    ${vague.length ? `<div class="sline vague"><p><b>Account${vague.length === 1 ? '' : 's'} named after a file</b>, not a real account. Say which account each one is, and Ledger moves its lines there (lines already in that account aren’t doubled).</p>
      ${canWrite ? `<datalist id="goodaccts">${good.map(a => `<option value="${esc(a)}">`).join('')}</datalist>
      <div class="renames">${vague.map((a, i) => `<label class="ren"><span>“${esc(a)}” <small>${per[a]} line${per[a] === 1 ? '' : 's'}</small></span>
        <input list="goodaccts" data-from="${i}" placeholder="e.g. Business Checking" value="${esc(good[0] || '')}"><button class="btn sm" data-ren="${i}">Move</button></label>`).join('')}</div>` : ''}</div>` : ''}
    ${junk.length || dups.length ? `<p class="hint">Removing can be undone.</p>` : ''}
  </div>`;
  const pick = k => (k === 'junk' ? junk : dups);
  el.querySelectorAll('[data-show]').forEach(b => b.onclick = () => show(pick(b.dataset.show), b.dataset.show === 'junk' ? 'lines with no words' : 'lines also in another account'));
  el.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => remove(pick(b.dataset.rm)));
  const fb = el.querySelector('#fixall');
  if (fb) fb.onclick = async () => { fb.disabled = true; fb.textContent = 'Fixing… (reading statements can take a minute)'; try { await fix(); } finally { fb.disabled = false; fb.textContent = 'Fix my books'; } };
  el.querySelectorAll('[data-ren]').forEach(b => b.onclick = () => {
    const to = el.querySelector(`[data-from="${b.dataset.ren}"]`).value.trim();
    if (to) rename(vague[b.dataset.ren], to);
  });
}
