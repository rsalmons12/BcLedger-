// What an owner's CPA usually asks for to do their personal return (Form 1040), per tax year.
// Each item can be marked "have it" (with the document uploaded), "not this year" or "not sure".
// No Social Security numbers, birth dates or bank account numbers are kept: the CPA collects those.

export const FILING = {
  single: 'Single', mfj: 'Married filing jointly', mfs: 'Married filing separately', hoh: 'Head of household', qss: 'Qualifying surviving spouse',
};

// [key, label, hint, amount label (optional)]
export const OWNER_ITEMS = [
  ['Income', [
    ['w2', 'W-2 wages', 'A W-2 from every job you or your spouse had'],
    ['k1', 'K-1s from other businesses or partnerships', 'This business\'s K-1 comes from your CPA; list any others'],
    ['int', 'Interest and dividends (1099-INT, 1099-DIV)', 'From banks and brokerage accounts'],
    ['broker', 'Stock, fund or crypto sales (1099-B)', 'Brokerage year-end statement; crypto exchange reports'],
    ['retire', 'Retirement or Social Security income (1099-R, SSA-1099)', ''],
    ['unemp', 'Unemployment or state tax refund (1099-G)', ''],
    ['rental', 'Rental property income and expenses', 'Rent received, mortgage interest, repairs, property tax for each rental'],
    ['otherinc', 'Other income (1099-NEC or 1099-MISC to you, gambling, alimony)', ''],
  ]],
  ['Deductions and credits', [
    ['mortgage', 'Home mortgage interest (1098)', ''],
    ['proptax', 'Property taxes on your home', 'From the 1098 or the town\'s tax bill', 'Amount paid'],
    ['charity', 'Charitable donations (personal)', 'Receipts for gifts of $250 or more'],
    ['health', 'Health insurance you paid for (1095-A, 1095-B, 1095-C)', 'Self-employed owners can often deduct premiums', 'Premiums you paid'],
    ['hsa', 'HSA contributions or withdrawals (5498-SA, 1099-SA)', ''],
    ['retcontrib', 'Retirement contributions (IRA, SEP-IRA, Solo 401(k))', 'Contributions for this year, including ones made before the filing deadline', 'Amount contributed'],
    ['student', 'Student loan interest or tuition (1098-E, 1098-T)', ''],
    ['childcare', 'Child or dependent care costs', 'Provider name, address and their tax ID, and the amount paid', 'Amount paid'],
    ['homeoffice', 'Home office', 'Square feet used only for the business, and the home\'s total square feet', 'Office sq ft / home sq ft'],
    ['miles', 'Business miles in your own car', 'Mileage log or total business miles', 'Business miles'],
  ]],
  ['Payments and other', [
    ['estfed', 'Federal estimated tax payments', 'Dates and amounts of each quarterly payment (Form 1040-ES)', 'Total paid'],
    ['eststate', 'State estimated tax payments', 'Dates and amounts', 'Total paid'],
    ['prior', 'Last year\'s tax return', 'Federal and state, if your CPA didn\'t prepare it'],
    ['letters', 'Letters from the IRS or state', 'Any notice received this year'],
    ['life', 'Life changes this year', 'Marriage, divorce, a new child, a move to another state, buying or selling a home'],
  ]],
];
export const ITEM_KEYS = OWNER_ITEMS.flatMap(([, list]) => list.map(([k]) => k));
const STATUS = new Set(['have', 'na', 'unsure', '']);

const str = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f]+/g, ' ').trim().slice(0, n);

export function cleanOwnerTax(d = {}) {
  const items = {};
  for (const k of ITEM_KEYS) {
    const x = d.items?.[k] || {};
    const status = STATUS.has(x.status) ? x.status : '';
    const amount = str(x.amount, 40), note = str(x.note, 300);
    if (status || amount || note) items[k] = { status, amount, note };
  }
  const dependents = d.dependents === '' || d.dependents == null ? null : Math.min(20, Math.max(0, parseInt(d.dependents, 10) || 0));
  return { filing: FILING[d.filing] ? d.filing : '', dependents, items, notes: str(d.notes, 4000) };
}

// How far along an owner's checklist is: answered items out of all.
export function ownerProgress(d = {}) {
  const done = ITEM_KEYS.filter(k => d.items?.[k]?.status === 'have' || d.items?.[k]?.status === 'na').length;
  return { done, total: ITEM_KEYS.length, unsure: ITEM_KEYS.filter(k => d.items?.[k]?.status === 'unsure').length };
}

// A plain-text checklist for the package.
export function ownerChecklistText(owner, year, d, docs, fromBooks) {
  const line = '-'.repeat(64), docsFor = k => docs.filter(x => x.type === k).map(x => x.filename);
  const out = [`${owner.name}: personal return (Form 1040) for ${year}`, line,
    `Filing status:  ${FILING[d.filing] || 'not given'}`, `Dependents:     ${d.dependents ?? 'not given'} (names, birth dates and SSNs go to the CPA directly)`];
  if (fromBooks) out.push('', 'FROM THE BUSINESS', line,
    `Ownership share:          ${owner.pct != null ? `${owner.pct}%` : 'not given'}`,
    `Share of net profit:      ${fromBooks.share != null ? fromBooks.share : 'needs the ownership share'}`,
    `Owner draws paid to them: ${fromBooks.draws}${fromBooks.drawsNote ? ` (${fromBooks.drawsNote})` : ''}`);
  for (const [group, list] of OWNER_ITEMS) {
    out.push('', group.toUpperCase(), line);
    for (const [k, label] of list) {
      const x = d.items?.[k] || {}, files = docsFor(k);
      const st = { have: 'HAVE IT', na: 'Not this year', unsure: 'NOT SURE: ask', '': 'Not answered' }[x.status || ''];
      out.push(`[${st}] ${label}${x.amount ? `: ${x.amount}` : ''}${x.note ? `. ${x.note}` : ''}${files.length ? `\n    Files: ${files.join(', ')}` : ''}`);
    }
  }
  const other = docs.filter(x => !ITEM_KEYS.includes(x.type)).map(x => x.filename);
  if (other.length) out.push('', 'OTHER FILES', line, ...other);
  if (d.notes) out.push('', 'NOTES', line, d.notes);
  return out.join('\r\n');
}
