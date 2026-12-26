// Undo and History: every change to the books is recorded on the server, so the
// last one (or any recent one) can be put back. Undoing is a change too, so it can be redone.
import { $, $$, esc, api, toast, B, can, dialog } from './lib.js';

let reload = async () => {}, last = null;

const ago = d => {
  const s = (Date.now() - new Date(d)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
};
const what = c => {
  const n = c.counts || {}, parts = [];
  if (n.changed) parts.push(`${n.changed} changed`);
  if (n.added) parts.push(`${n.added} added`);
  if (n.removed) parts.push(`${n.removed} removed`);
  return parts.join(', ');
};

function setButton(c) {
  last = c;
  const b = $('#undobtn');
  if (!b) return;
  b.disabled = !c || !can('write');
  b.title = c ? `Undo: ${c.label} (Ctrl+Z)` : 'Nothing to undo';
}

export async function refresh() {
  if (!can('write')) { setButton(null); return; }
  const { changes } = await api(B('/history')).catch(() => ({ changes: [] }));
  setButton(changes.find(c => !c.undone_at) || null);
}

async function undo(c) {
  const r = await api(B(`/history/${c.id}/undo`), { method: 'POST' });
  await reload();
  await refresh();
  const redo = r._change;
  toast(`Undone: ${c.label}.`, redo ? [{ label: 'Redo', run: () => undo(redo) }] : [], 12000);
}

// "Undo everything from the last 5 minutes": the books go back to how they were then.
const WINDOWS = [[60, '1 min'], [180, '3 min'], [300, '5 min'], [900, '15 min'], [3600, '1 hour'], [86400, 'Today']];
const since = (changes, secs) => {
  const from = secs === 86400 ? new Date().setHours(0, 0, 0, 0) : Date.now() - secs * 1000;
  return changes.filter(c => !c.undone_at && new Date(c.created_at) >= from);
};

// Undo, newest first, every change made since then. Undoing an undo brings that change back,
// and it is then undone too, so the books end up as they were at that moment.
async function undoSince(secs) {
  const from = secs === 86400 ? new Date().setHours(0, 0, 0, 0) : Date.now() - secs * 1000;
  const start = (await api(B('/history'))).changes[0]?.id || 0; // undos made here are newer than this
  let n = 0;
  for (let i = 0; i < 200; i++) {
    const { changes } = await api(B('/history'));
    const c = changes.find(x => !x.undone_at && x.id <= start && new Date(x.created_at) >= from);
    if (!c) break;
    await api(B(`/history/${c.id}/undo`), { method: 'POST' });
    n++;
  }
  await reload();
  await refresh();
  return n;
}

async function open() {
  const { changes } = await api(B('/history'));
  const el = dialog(`<h2>History</h2>
    <p class="hint">Every change to these books, newest first. Undo puts the transactions, rules and contractors back exactly as they were before that change. Undoing is recorded too, so you can redo it.</p>
    ${can('write') ? `<div class="undowin"><b>Undo everything from the last</b>
      ${WINDOWS.map(([s, l]) => `<button class="btn sm ghost" data-win="${s}" ${since(changes, s).length ? '' : 'disabled'}>${l}</button>`).join('')}
      <div id="winask" hidden></div></div>` : ''}
    <ul class="list histlist">${changes.length ? changes.map(c => `<li class="${c.undone_at ? 'undone' : ''}"><span><b>${esc(c.label)}</b>
      <span class="sub">${esc(ago(c.created_at))}${c.who ? ` · ${esc(c.who)}` : ''}${what(c) ? ` · ${esc(what(c))}` : ''}${c.undone_at ? ' · undone' : ''}</span></span>
      ${can('write') && !c.undone_at ? `<button class="btn sm ghost" data-undo="${c.id}">Undo</button>` : ''}</li>`).join('') : '<li class="hint">No changes yet.</li>'}</ul>
    <p class="hint">If later changes touched the same transactions, undoing an older change puts those back too. Undo the newest first when you can. A year that is closed can't be changed until you reopen it.</p>
    <div class="dlgfoot"><button class="btn" data-close>Close</button></div>`, { wide: true });
  $$('[data-win]', el).forEach(b => b.onclick = () => {
    const secs = Number(b.dataset.win), list = since(changes, secs), ask = $('#winask', el);
    ask.hidden = false;
    ask.innerHTML = `<p>This undoes <b>${list.length} change${list.length === 1 ? '' : 's'}</b> ${secs === 86400 ? 'made today' : `from the last ${esc(b.textContent.trim())}`}:</p>
      <ul>${list.slice(0, 8).map(c => `<li>${esc(c.label)} <span class="sub">${esc(ago(c.created_at))}${what(c) ? ` · ${esc(what(c))}` : ''}</span></li>`).join('')}${list.length > 8 ? `<li class="sub">and ${list.length - 8} more</li>` : ''}</ul>
      <button class="btn sm primary" data-yeswin>Yes, undo ${list.length === 1 ? 'it' : `all ${list.length}`}</button> <button class="btn sm ghost" data-nowin>Cancel</button>`;
    $('[data-nowin]', ask).onclick = () => { ask.hidden = true; };
    $('[data-yeswin]', ask).onclick = async e => {
      e.target.disabled = true;
      try {
        const n = await undoSince(secs);
        $('#dlg').close();
        toast(`Undid ${n} change${n === 1 ? '' : 's'}. The books are back to how they were ${secs === 86400 ? 'this morning' : `${b.textContent.trim()} ago`}. Each undo is in History if you want one back.`, [], 12000);
      } catch (err) { toast(err.message); e.target.disabled = false; }
    };
  });
  $$('[data-undo]', el).forEach(b => b.onclick = async () => {
    const c = changes.find(x => String(x.id) === b.dataset.undo);
    b.disabled = true;
    try { await undo(c); $('#dlg').close(); } catch (e) { toast(e.message); b.disabled = false; }
  });
}

export function init(opts) {
  reload = opts.reload;
  addEventListener('ledger:change', e => setButton(e.detail));
  $('#undobtn').onclick = async () => { if (last) try { await undo(last); } catch (e) { toast(e.message); } };
  $('#histbtn').onclick = () => open().catch(e => toast(e.message));
  // Ctrl+Z / Cmd+Z, except while typing.
  addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) && !$('#dlg').open && last) {
      e.preventDefault();
      undo(last).catch(err => toast(err.message));
    }
  });
}
