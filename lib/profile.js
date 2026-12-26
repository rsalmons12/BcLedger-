// The business profile for the CPA: who the business is (EIN, entity, owners), kept with the
// books and put in the year-end package. No Social Security numbers: the CPA collects those directly.

export const ENTITIES = {
  sole: 'Sole proprietor (Schedule C)',
  smllc: 'Single-member LLC (Schedule C)',
  partnership: 'Partnership or multi-member LLC (Form 1065)',
  scorp: 'S corporation (Form 1120-S)',
  ccorp: 'C corporation (Form 1120)',
  nonprofit: 'Nonprofit',
  other: 'Other / not sure',
};
export const METHODS = { cash: 'Cash', accrual: 'Accrual' };

const str = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, n);
const longStr = (v, n = 4000) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]+/g, ' ').trim().slice(0, n);
const date = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

// Nine digits as XX-XXXXXXX; anything else is kept as typed so nothing is lost.
export function formatEIN(v) {
  const s = str(v, 20), d = s.replace(/\D/g, '');
  return d.length === 9 ? `${d.slice(0, 2)}-${d.slice(2)}` : s;
}

export function cleanProfile(p = {}) {
  const owners = (Array.isArray(p.owners) ? p.owners : []).slice(0, 20).map(o => ({
    name: str(o?.name, 100), title: str(o?.title, 60),
    pct: o?.pct === '' || o?.pct == null || !Number.isFinite(Number(o.pct)) ? null : Math.min(100, Math.max(0, Math.round(Number(o.pct) * 100) / 100)),
    email: str(o?.email, 120), phone: str(o?.phone, 40), address: str(o?.address, 300),
  })).filter(o => o.name);
  return {
    dba: str(p.dba), ein: formatEIN(p.ein), entity: ENTITIES[p.entity] ? p.entity : '',
    state: str(p.state, 40), started: date(p.started), activity: str(p.activity, 200), naics: str(p.naics, 10).replace(/\D/g, ''),
    method: METHODS[p.method] ? p.method : '', yearEnd: str(p.yearEnd, 40),
    cpaName: str(p.cpaName, 100), cpaEmail: str(p.cpaEmail, 120), cpaPhone: str(p.cpaPhone, 40),
    owners, notes: longStr(p.notes),
  };
}

// What's still missing for a CPA to start, as short phrases.
export function profileGaps(p = {}) {
  const gaps = [];
  if (!/^\d{2}-\d{7}$/.test(p.ein || '')) gaps.push(p.ein ? 'EIN should be 9 digits (XX-XXXXXXX)' : 'EIN');
  if (!p.entity) gaps.push('type of business (sole proprietor, LLC, partnership, S corp…)');
  if (!p.activity) gaps.push('what the business does');
  if (!p.owners?.length) gaps.push('owners');
  else {
    const withPct = p.owners.filter(o => o.pct != null);
    const total = withPct.reduce((s, o) => s + o.pct, 0);
    if (withPct.length < p.owners.length) gaps.push('each owner’s share (%)');
    else if (Math.abs(total - 100) > 0.01) gaps.push(`owners’ shares add up to ${total}%, not 100%`);
  }
  if (!p.method) gaps.push('accounting method (cash or accrual)');
  return gaps;
}

// Plain lines for the package's read-me and summary sheet.
export function profileRows(book, p = {}) {
  const rows = [
    ['Legal name', book.legal_name || book.name], ['Doing business as', p.dba], ['EIN', p.ein],
    ['Type of business', ENTITIES[p.entity] || ''], ['State formed in', p.state], ['Date started', p.started],
    ['What the business does', p.activity], ['NAICS code', p.naics], ['Accounting method', METHODS[p.method] || ''],
    ['Tax year ends', p.yearEnd || 'December 31'], ['Address', (book.address || '').replace(/\n/g, ', ')],
    ['Phone', book.phone], ['Email', book.email],
    ['CPA', [p.cpaName, p.cpaEmail, p.cpaPhone].filter(Boolean).join(' · ')],
  ].filter(([, v]) => v);
  const owners = (p.owners || []).map(o => [`Owner: ${o.name}`, [o.title, o.pct != null ? `${o.pct}%` : '', o.email, o.phone, o.address].filter(Boolean).join(' · ')]);
  return [...rows, ...owners];
}
