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

async function open() {
  const { changes } = await api(B('/history'));
  const el = dialog(`<h2>History</h2>
    <p class="hint">Every change to these books, newest first. Undo puts the transactions, rules and contractors back exactly as they were before that change. Undoing is recorded too, so you can redo it.</p>
    <ul class="list histlist">${changes.length ? changes.map(c => `<li class="${c.undone_at ? 'undone' : ''}"><span><b>${esc(c.label)}</b>
      <span class="sub">${esc(ago(c.created_at))}${c.who ? ` · ${esc(c.who)}` : ''}${what(c) ? ` · ${esc(what(c))}` : ''}${c.undone_at ? ' · undone' : ''}</span></span>
      ${can('write') && !c.undone_at ? `<button class="btn sm ghost" data-undo="${c.id}">Undo</button>` : ''}</li>`).join('') : '<li class="hint">No changes yet.</li>'}</ul>
    <p class="hint">If later changes touched the same transactions, undoing an older change puts those back too. Undo the newest first when you can. A year that is closed can't be changed until you reopen it.</p>
    <div class="dlgfoot"><button class="btn" data-close>Close</button></div>`, { wide: true });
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
