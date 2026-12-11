// Your contractors: add their names once, then pick them while sorting checks,
// Zelle and app payments. Each one is on the 1099 list and files under their kind of work.
import { $, $$, esc, api, toast, B, can, dialog, catOptions } from './lib.js';

const key = n => String(n || '').toLowerCase().replace(/\b(llc|inc|co|corp|ltd|the)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
export const find = (list, name) => (list || []).find(c => key(name) && key(c.name) === key(name));

export function open(data, done) {
  let list = data.contractors || [];
  const spend = data.categories.filter(c => c.kind === 'spend' && !['Uncategorized', 'Checks & payments to review', 'Large items to sort'].includes(c.name));
  const work = spend.some(c => c.name === 'Contract labor') ? 'Contract labor' : spend[0]?.name;
  const el = dialog(`<h2>Your contractors</h2>
    <p class="hint">Add the people and companies you pay for work. While sorting, pick a name from the list and the payment is filed under their kind of work and counted on the 1099 list. You only enter each name once.</p>
    ${can('write') ? `<form id="ctform" class="ctform">
      <label class="field">Names<textarea id="ctnames" rows="3" placeholder="One per line, e.g.&#10;John Smith&#10;ABC Plumbing LLC"></textarea></label>
      <label class="field">Kind of work<select id="ctcat">${catOptions(spend, work)}</select><span class="hint">Contract labor, Legal &amp; professional and Repairs get a 1099-NEC; Rent a 1099-MISC.</span></label>
      <div><button class="btn primary">Add</button></div>
    </form>` : ''}
    <ul class="list ctlist" id="ctlist"></ul>
    <div class="dlgfoot"><button class="btn" data-close>Done</button></div>`, { wide: true });
  const draw = () => {
    $('#ctlist', el).innerHTML = list.length ? list.map(c => `<li><span><b>${esc(c.name)}</b><span class="sub">${esc(c.category || 'No kind of work set')}${c.w9 ? ' · W-9 on file' : ''}</span></span>${can('write') ? `<button class="x" data-rm="${esc(c.key)}" aria-label="Remove ${esc(c.name)}">Remove</button>` : ''}</li>`).join('')
      : '<li class="hint">No contractors yet.</li>';
    $$('[data-rm]', el).forEach(b => b.onclick = async () => {
      ({ contractors: list } = await api(B('/contractors/' + encodeURIComponent(b.dataset.rm)), { method: 'DELETE' }));
      data.contractors = list; draw();
    });
  };
  draw();
  const f = $('#ctform', el);
  if (f) f.onsubmit = async e => {
    e.preventDefault();
    const names = $('#ctnames', el).value.split('\n').map(s => s.trim()).filter(Boolean);
    if (!names.length) return $('#ctnames', el).focus();
    const btn = $('button', f); btn.disabled = true;
    try {
      const r = await api(B('/contractors'), { json: { names, category: $('#ctcat', el).value } });
      list = r.contractors; data.contractors = list;
      $('#ctnames', el).value = '';
      const n = names.length - r.skipped.length;
      toast(`Added ${n} contractor${n === 1 ? '' : 's'}. Payments to them already in the books were filed too.`);
      draw();
    } catch (err) { toast(err.message); } finally { btn.disabled = false; }
  };
  $('#dlg').addEventListener('close', () => done?.(), { once: true });
  return el;
}
