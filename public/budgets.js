// Monthly budgets per spending category.
import { $, $$, esc, fmt0, monthName, api, toast, can, B } from './lib.js';

let month = '';

export async function show(el, opts) {
  const d = opts.data() || await api(B('/data'));
  const months = [...new Set(d.transactions.map(t => t.date.slice(0, 7)))].sort().reverse();
  const now = new Date().toISOString().slice(0, 7);
  if (!months.includes(now)) months.unshift(now);
  if (!month || !months.includes(month)) month = months.includes(now) && d.transactions.some(t => t.date.startsWith(now)) ? now : months.find(m => d.transactions.some(t => t.date.startsWith(m))) || now;

  const spend = d.categories.filter(c => c.kind === 'spend' && c.name !== 'Uncategorized');
  const sum = (cat, m) => 0 - d.transactions.filter(t => t.category === cat && t.date.startsWith(m)).reduce((s, t) => s + t.amount, 0) + 0;
  const prev3 = (() => { const out = []; let [y, mo] = month.split('-').map(Number); for (let i = 0; i < 3; i++) { mo--; if (!mo) { mo = 12; y--; } out.push(`${y}-${String(mo).padStart(2, '0')}`); } return out; })();
  const rows = spend.map(c => ({ ...c, spent: sum(c.name, month), avg: prev3.reduce((s, m) => s + sum(c.name, m), 0) / 3 }));
  const budgeted = rows.filter(r => r.budget);
  const totB = budgeted.reduce((s, r) => s + r.budget, 0), totS = budgeted.reduce((s, r) => s + r.spent, 0);
  const over = budgeted.filter(r => r.spent > r.budget);
  const edit = can('settings');

  el.innerHTML = `
    <div class="viewhead"><h1>Budgets</h1><select id="bmonth" aria-label="Month">${months.map(m => `<option value="${m}"${m === month ? ' selected' : ''}>${monthName(m)}</option>`).join('')}</select></div>
    <div class="kpis">
      <div class="kpi"><div class="l">Budgeted</div><div class="v">${fmt0(totB)}</div><span class="d">${budgeted.length} of ${rows.length} categories</span></div>
      <div class="kpi out"><div class="l">Spent in those</div><div class="v">${fmt0(totS)}</div><span class="d">${totB ? Math.round(totS / totB * 100) + '% of budget' : ' '}</span></div>
      <div class="kpi"><div class="l">Over budget</div><div class="v">${over.length}</div><span class="d">${over.map(r => esc(r.name)).join(', ') || 'None'}</span></div>
    </div>
    <p class="hint">${edit ? 'Set a monthly amount for any category. Leave it blank for no budget. The 3-month average helps you pick a number.' : 'Only owners and managers can change budgets.'}</p>
    <div class="scroll"><table class="tx budgets">
      <thead><tr><th>Category</th><th class="num">Monthly budget</th><th class="num">Spent</th><th class="barcol">Progress</th><th class="num">3-month avg</th></tr></thead>
      <tbody>${rows.map(r => {
        const pct = r.budget ? Math.min(100, r.spent / r.budget * 100) : 0;
        return `<tr><td>${esc(r.name)}${r.tax_line ? `<span class="meta">${esc(r.tax_line)}</span>` : ''}</td>
          <td class="num">${edit ? `<input class="bud" type="number" min="0" step="1" data-cat="${esc(r.name)}" value="${r.budget ?? ''}" placeholder="—" aria-label="Budget for ${esc(r.name)}">` : r.budget ? fmt0(r.budget) : '—'}</td>
          <td class="num amt">${fmt0(r.spent)}</td>
          <td class="barcol">${r.budget ? `<div class="meter${r.spent > r.budget ? ' over' : ''}"><i style="width:${pct.toFixed(1)}%"></i></div><span class="meta">${r.spent > r.budget ? `${fmt0(r.spent - r.budget)} over` : `${fmt0(r.budget - r.spent)} left`}</span>` : ''}</td>
          <td class="num">${fmt0(r.avg)}${edit && !r.budget && r.avg > 0 ? ` <button class="notebtn useavg" data-cat="${esc(r.name)}" data-v="${Math.ceil(r.avg / 10) * 10}">use</button>` : ''}</td></tr>`;
      }).join('')}</tbody></table></div>`;

  $('#bmonth', el).onchange = e => { month = e.target.value; show(el, opts); };
  const save = async (cat, value) => {
    try {
      await api(B('/categories/' + encodeURIComponent(cat)), { method: 'PATCH', json: { budget: value === '' ? null : Number(value) } });
      await opts.reload(); await show(el, opts);
      toast(value === '' ? `Budget removed for ${cat}.` : `Budget for ${cat} set to ${fmt0(Number(value))} a month.`);
    } catch (e) { toast(e.message); }
  };
  $$('.bud', el).forEach(inp => inp.onchange = () => save(inp.dataset.cat, inp.value));
  $$('.useavg', el).forEach(b => b.onclick = () => save(b.dataset.cat, b.dataset.v));
}
