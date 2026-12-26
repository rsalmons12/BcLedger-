// Printable 1099s: the recipient's copy (Copy B) of each 1099-NEC and 1099-MISC, filled in
// from the books, plus a filing sheet for the IRS's free e-file site (IRIS).
// Only the last 4 digits of a recipient's tax ID are kept; the IRS allows payee copies to
// show just those. The full number is typed into IRIS when filing, never stored here.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const lines = s => String(s || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);

// Masked as on a payee statement: ***-**-1234 for an SSN, **-***1234 for an EIN.
export function maskTIN(last4, kind) {
  if (!/^\d{4}$/.test(String(last4 || ''))) return '';
  return kind === 'ein' ? `**-***${last4}` : `***-**-${last4}`;
}

// Recipients' copies are due January 31; on a weekend, the next Monday.
export function dueDate(year) {
  const d = new Date(Date.UTC(Number(year) + 1, 0, 31));
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

const FORMS = {
  '1099-NEC': { title: 'Nonemployee Compensation', omb: '1545-0116', box: '1 Nonemployee compensation', amount: v => v.nec + v.app },
  '1099-MISC': { title: 'Miscellaneous Information', omb: '1545-0115', box: '1 Rents', amount: v => v.misc },
};

// Every form to print: one per recipient per form type they need.
export function formsToPrint(rep, only) {
  const out = [];
  for (const v of rep.vendors) {
    if (!v.needs || (only && v.key !== only)) continue;
    for (const f of v.forms) out.push({ v, form: f, amount: Math.round(FORMS[f].amount(v) * 100) / 100 });
  }
  return out;
}

// What's missing before the forms can go out, as short phrases.
export function formGaps(book, profile, items) {
  const payer = [];
  if (!(book.legal_name || book.name)) payer.push('business legal name');
  if (!/^\d{2}-\d{7}$/.test(profile.ein || '')) payer.push('EIN (CPA review tab → Business profile)');
  if (lines(book.address).length < 2) payer.push('business street address and city, state, ZIP (Settings → Business)');
  const people = [];
  for (const { v } of items) {
    const miss = [];
    if (lines(v.address).length < 2) miss.push('mailing address');
    if (!maskTIN(v.tin4, v.tinKind)) miss.push('last 4 of their tax ID');
    if (!v.w9) miss.push('W-9');
    if (miss.length && !people.some(p => p.key === v.key)) people.push({ key: v.key, name: v.name, miss });
  }
  return { payer, people };
}

function copyB(book, profile, year, { v, form, amount }) {
  const f = FORMS[form];
  const payer = [book.legal_name || book.name, ...lines(book.address), book.phone].filter(Boolean);
  const to = lines(v.address);
  return `<section class="form">
  <div class="top"><div><b>Form ${form}</b><span>${esc(f.title)}</span></div><div class="cy">For calendar year <b>${esc(year)}</b></div>
    <div class="copy"><b>Copy B</b><span>For Recipient</span><small>OMB No. ${f.omb}</small></div></div>
  <div class="grid">
    <div class="cell payer"><label>PAYER'S name, street address, city or town, state or province, country, ZIP or foreign postal code, and telephone no.</label>${payer.map(l => `<div>${esc(l)}</div>`).join('') || '<div class="miss">missing</div>'}</div>
    <div class="cell box1"><label>${esc(f.box)}</label><div class="amt">$ ${money(amount)}</div></div>
    <div class="cell"><label>PAYER'S TIN</label><div>${esc(profile.ein) || '<span class="miss">missing</span>'}</div></div>
    <div class="cell"><label>RECIPIENT'S TIN</label><div>${esc(maskTIN(v.tin4, v.tinKind)) || '<span class="miss">missing</span>'}</div></div>
    <div class="cell"><label>RECIPIENT'S name</label><div>${esc(v.name)}</div></div>
    <div class="cell"><label>4 Federal income tax withheld</label><div class="amt">$ 0.00</div></div>
    <div class="cell wide"><label>Street address (including apt. no.)</label><div>${esc(to[0] || '') || '<span class="miss">missing</span>'}</div></div>
    <div class="cell wide"><label>City or town, state or province, country, and ZIP or foreign postal code</label><div>${esc(to.slice(1).join(', ')) || '<span class="miss">missing</span>'}</div></div>
  </div>
  <p class="legend"><b>This is important tax information and is being furnished to the IRS.</b> If you are required to file a return, a negligence penalty or other sanction may be imposed on you if this income is taxable and the IRS determines that it has not been reported.
  ${form === '1099-NEC' ? 'Box 1 shows nonemployee compensation: report it on Schedule C or F if you are self-employed, or as instructed in the Form 1099-NEC recipient instructions.' : 'Box 1 shows rents: report them on Schedule E (or Schedule C if you provide significant services).'}
  Recipient's taxpayer identification number is shown truncated for your protection. Instructions for recipient: www.irs.gov/Form${form.replace('-', '')}.</p>
  <div class="foot">Form ${form} · (keep for your records) · Department of the Treasury - Internal Revenue Service · Prepared from ${esc(book.legal_name || book.name)}'s books</div>
</section>`;
}

export function render1099Page({ book, profile, rep, only }) {
  const items = formsToPrint(rep, only);
  const gaps = formGaps(book, profile, items);
  const year = rep.year;
  const total = items.reduce((s, i) => s + i.amount, 0);
  const sheet = `<table class="sheet"><thead><tr><th>Recipient</th><th>Tax ID</th><th>Address</th><th>Form</th><th>Box</th><th class="num">Amount</th><th>W-9</th></tr></thead><tbody>
    ${items.map(({ v, form, amount }) => `<tr><td>${esc(v.name)}</td><td>${esc(maskTIN(v.tin4, v.tinKind)) || '<span class="miss">missing</span>'}</td>
      <td>${lines(v.address).map(esc).join(', ') || '<span class="miss">missing</span>'}</td><td>${form}</td><td>${esc(FORMS[form].box)}</td><td class="num">$${money(amount)}</td><td>${v.w9 ? 'Yes' : '<span class="miss">No</span>'}</td></tr>`).join('')}
    </tbody><tfoot><tr><td colspan="5">${items.length} form${items.length === 1 ? '' : 's'}</td><td class="num">$${money(total)}</td><td></td></tr></tfoot></table>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(book.name)} 1099s ${esc(year)}</title>
<style>
  body{font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#111;margin:0;background:#f4f7f2}
  .screen{max-width:900px;margin:0 auto;padding:24px}
  .screen h1{font-size:24px;margin:0 0 4px} .screen h2{font-size:17px;margin:24px 0 6px}
  .btn{display:inline-block;background:#86dc72;color:#111;border:0;border-radius:8px;padding:10px 18px;font:600 15px system-ui;cursor:pointer;text-decoration:none}
  .warn{background:#fff4f2;border:1px solid #f1b8ad;border-radius:8px;padding:10px 14px;margin:12px 0} .warn ul{margin:4px 0 0;padding-left:20px}
  .note{background:#fff;border:1px solid #dfe6db;border-radius:8px;padding:12px 16px;margin:12px 0}
  .miss{color:#c0341d;font-weight:600}
  table.sheet{width:100%;border-collapse:collapse;background:#fff;font-size:13px} .sheet th,.sheet td{border-bottom:1px solid #e2e8de;padding:6px 8px;text-align:left;vertical-align:top}
  .sheet .num{text-align:right;white-space:nowrap} .sheet tfoot td{font-weight:700}
  .forms{max-width:900px;margin:0 auto;padding:0 24px 40px}
  .form{background:#fff;border:1.5px solid #111;padding:14px 16px;margin:18px 0;page-break-inside:avoid;break-inside:avoid;font-size:12px}
  .form .top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border-bottom:1.5px solid #111;padding-bottom:8px}
  .form .top b{font-size:16px;display:block} .form .top span{display:block} .form .cy{text-align:center}
  .form .copy{text-align:right} .form .copy small{display:block;color:#444}
  .form .grid{display:grid;grid-template-columns:1fr 1fr;border-left:1px solid #111;border-top:1px solid #111;margin-top:10px}
  .form .cell{border-right:1px solid #111;border-bottom:1px solid #111;padding:4px 8px;min-height:38px}
  .form .cell.payer{min-height:96px} .form .cell.wide{grid-column:1/3}
  .form label{display:block;font-size:9.5px;text-transform:none;color:#333;margin-bottom:2px}
  .form .amt{font-size:16px;font-weight:700} .form .legend{font-size:10.5px;color:#222;margin:8px 0 4px} .form .foot{font-size:10px;color:#555}
  @media print{ body{background:#fff} .screen{display:none} .forms{padding:0;max-width:none} .form{margin:0 0 .3in;padding:8px 12px;font-size:11px} .form .cell{min-height:30px;padding:3px 8px} .form .cell.payer{min-height:78px} .form .legend{font-size:9.5px;margin:6px 0 2px} @page{size:letter;margin:.4in} }
</style></head><body>
<div class="screen">
  <h1>1099s for ${esc(year)}</h1>
  <p>${items.length ? `${items.length} form${items.length === 1 ? '' : 's'} for ${new Set(items.map(i => i.v.key)).size} recipient${new Set(items.map(i => i.v.key)).size === 1 ? '' : 's'}, totalling $${money(total)}.
    Recipients' copies are due <b>${esc(dueDate(year))}</b>.` : `Nobody in ${esc(year)} was paid enough to need a 1099. The list on the Reports tab shows who was counted.`}</p>
  ${items.length ? '<p><button class="btn" onclick="print()">Print recipients\' copies</button></p>' : ''}
  ${gaps.payer.length || gaps.people.length ? `<div class="warn"><b>Fill these in first</b> (on the Reports tab's 1099 list, unless it says otherwise). Missing items show in red on the forms.<ul>
    ${gaps.payer.length ? `<li>Your business: ${gaps.payer.map(esc).join('; ')}</li>` : ''}
    ${gaps.people.map(p => `<li>${esc(p.name)}: ${p.miss.map(esc).join(', ')}</li>`).join('')}</ul></div>` : ''}
  ${items.length ? `<div class="note"><b>How to send them</b><ol>
    <li><b>Recipients:</b> print the copies below (two to a page) and mail or hand one to each person by ${esc(dueDate(year))}. Email works only if they agreed to get it electronically.</li>
    <li><b>The IRS:</b> these copies can't be sent to the IRS: the IRS's copy (Copy A) has to be e-filed or printed on its official red forms. The free way is the IRS's own site, <b>IRIS</b> (search "IRS IRIS"). Type in each line of the sheet below, with the full tax ID from that person's W-9. If you file 10 or more information returns in total, e-filing is required.</li>
    <li><b>Your state</b> may want a copy too; ask your CPA. Or hand this page and the W-9s to your CPA and let them file.</li></ol>
    <p>Not tax advice: check the list with your CPA before sending.</p></div>
  <h2>Filing sheet</h2>${sheet}` : ''}
</div>
<div class="forms">${items.map(i => copyB(book, profile, year, i)).join('')}</div>
</body></html>`;
}
