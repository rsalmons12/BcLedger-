// Lines that are probably not real transactions, so the totals can be trusted:
// - no words at all ("12,345.67 07/10"): balance tables or merged check rows from a PDF;
// - the same line in two accounts: one statement imported twice under different account names.
import { esc, fmt0 } from './lib.js';

const words = d => /[a-z]{2,}/i.test(d.replace(/\b(check|chk)\b/gi, ''));
const norm = d => d.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function find(transactions) {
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
    // Keep the copy in the account with the most transactions; the others are the repeats.
    const keep = accounts.sort((a, b) => perAcct[b] - perAcct[a] || a.localeCompare(b))[0];
    for (const t of list) if (t.account !== keep && !junkIds.has(t.id)) dups.push(t);
  }
  return { junk, dups };
}

const sums = list => ({ inn: list.filter(t => t.amount > 0).reduce((s, t) => s + t.amount, 0), out: list.filter(t => t.amount < 0).reduce((s, t) => s - t.amount, 0) });

export function render(el, { transactions, canWrite, show, remove }) {
  const { junk, dups } = find(transactions);
  if (!junk.length && !dups.length) { el.hidden = true; return; }
  const j = sums(junk), d = sums(dups);
  const dupAccts = [...new Set(dups.map(t => t.account))];
  el.hidden = false;
  el.innerHTML = `<div class="panel suspect">
    <div class="ph"><h2>These totals may be off</h2></div>
    ${junk.length ? `<div class="sline"><p><b>${junk.length.toLocaleString()} line${junk.length === 1 ? '' : 's'} with no words in the description</b> (${fmt0(j.inn)} in, ${fmt0(j.out)} out).
      These are usually balances from a statement's "daily balance" table, or several checks run together, read from a PDF as if they were transactions.</p>
      <span class="btns"><button class="btn sm ghost" data-show="junk">Show them</button>${canWrite ? '<button class="btn sm" data-rm="junk">Remove them</button>' : ''}</span></div>` : ''}
    ${dups.length ? `<div class="sline"><p><b>${dups.length.toLocaleString()} line${dups.length === 1 ? '' : 's'} also in another account</b> (${fmt0(d.inn)} in, ${fmt0(d.out)} out), in ${dupAccts.slice(0, 4).map(a => `“${esc(a)}”`).join(', ')}${dupAccts.length > 4 ? '…' : ''}.
      Same date, amount and description: most likely the same statement imported twice under different account names.</p>
      <span class="btns"><button class="btn sm ghost" data-show="dups">Show them</button>${canWrite ? '<button class="btn sm" data-rm="dups">Remove the repeats</button>' : ''}</span></div>` : ''}
    <p class="hint">Removing can be undone. Checks run together on one line are best fixed by removing that statement under Statements (bottom of this page) and dropping it in again.</p>
  </div>`;
  const pick = k => (k === 'junk' ? junk : dups);
  el.querySelectorAll('[data-show]').forEach(b => b.onclick = () => show(pick(b.dataset.show), b.dataset.show === 'junk' ? 'lines with no words' : 'lines also in another account'));
  el.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => remove(pick(b.dataset.rm)));
}
