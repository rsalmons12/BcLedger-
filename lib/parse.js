// Turns statement files into rows of {date: 'YYYY-MM-DD', description, amount}.
// Money out is negative, money in is positive (after the optional sign flip).

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function iso(y, m, d) {
  if (!(y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// US-style dates by default (MM/DD); falls back to DD/MM when the first part is > 12.
export function parseDate(raw, yearHint) {
  const s = String(raw ?? '').trim().replace(/^"|"$/g, '');
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})/))) return iso(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?\b/))) {
    let y = m[3] ? +m[3] : yearHint;
    if (!y) return null;
    if (y < 100) y += 2000;
    let a = +m[1], b = +m[2];
    if (a > 12 && b <= 12) [a, b] = [b, a];
    return iso(y, a, b);
  }
  if ((m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?/)) && MONTHS[m[1].toLowerCase()]) {
    return iso(m[3] ? +m[3] : yearHint, MONTHS[m[1].toLowerCase()], +m[2]);
  }
  if ((m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3})[a-z]*\.?[\s,-]*(\d{2,4})?/)) && MONTHS[m[2].toLowerCase()]) {
    let y = m[3] ? +m[3] : yearHint;
    if (y && y < 100) y += 2000;
    return iso(y, MONTHS[m[2].toLowerCase()], +m[1]);
  }
  return null;
}

export function parseAmount(raw) {
  const s = String(raw ?? '').trim();
  if (!s || !/\d/.test(s)) return null;
  const neg = /^\(.*\)$/.test(s) || /^-|-$|^\$\s*-|\bDR\b/i.test(s);
  let num = s.replace(/[^\d.,]/g, '');
  // "1.234,56" (European) → 1234.56
  if (/,\d{2}$/.test(num) && !/\.\d{2}$/.test(num)) num = num.replace(/\./g, '').replace(',', '.');
  else num = num.replace(/,/g, '');
  const n = parseFloat(num);
  if (!isFinite(n)) return null;
  return Math.round((neg ? -n : n) * 100) / 100;
}

export function parseCSVText(text) {
  text = text.replace(/^﻿/, '');
  const head = text.split(/\r?\n/).slice(0, 10).join('\n');
  const delim = [',', ';', '\t', '|'].map(d => [d, head.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = '';
      if (row.some(x => x.trim() !== '')) rows.push(row);
      row = [];
    } else f += c;
  }
  row.push(f);
  if (row.some(x => x.trim() !== '')) rows.push(row);
  return rows.map(r => r.map(x => x.trim()));
}

function findCol(header, patterns) {
  for (const re of patterns) {
    const i = header.findIndex(h => re.test(h));
    if (i >= 0) return i;
  }
  return -1;
}

export function parseCSV(text) {
  return parseRows(parseCSVText(text));
}

// Excel (.xlsx) statements: first worksheet, read as rows of text.
export async function parseXLSX(buffer) {
  return parseRows(await xlsxToRows(buffer));
}

// First sheet with data, as rows of trimmed strings (dates as YYYY-MM-DD).
export async function xlsxToRows(buffer) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets.find(w => w.actualRowCount > 1) || wb.worksheets[0];
  if (!ws) return [];
  const cell = v => {
    if (v == null) return '';
    if (v instanceof Date) return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
    if (typeof v === 'object') return String(v.result ?? v.text ?? (v.richText ? v.richText.map(t => t.text).join('') : ''));
    return String(v);
  };
  const rows = [];
  ws.eachRow({ includeEmpty: false }, row => {
    const vals = [];
    for (let i = 1; i <= ws.columnCount; i++) vals.push(cell(row.getCell(i).value).trim());
    if (vals.some(Boolean)) rows.push(vals);
  });
  return rows;
}

// rows: table of strings. forced (optional): { start, date, desc, memo, amount, debit, credit, category }
// with column indexes (-1 for none) chosen by a person; start is the first data row.
// Returns the transactions plus the column map used, so it can be shown and corrected.
export function parseRows(rows, forced) {
  let map = forced ? { type: -1, memo: -1, category: -1, debit: -1, credit: -1, amount: -1, ...forced } : null, start = forced?.start ?? 0;
  for (let h = 0; !map && h < Math.min(rows.length, 20); h++) {
    const hdr = rows[h].map(x => String(x).toLowerCase().trim());
    // A heading row has no dates or money in it; the rows below it do.
    if (hdr.some(v => parseDate(v))) continue;
    const below = rows.slice(h + 1, h + 6);
    const looks = (i, fn) => below.length > 0 && below.filter(r => fn(r[i])).length >= Math.ceil(below.length / 2);
    const byData = (fn, skip = []) => hdr.findIndex((v, i) => v && !skip.includes(i) && looks(i, fn));
    let date = findCol(hdr, [/^(transaction|trans\.?|txn)? ?date$/, /^posted date$|^posting date$|^post date$/, /date/, /^(when|day|on|paid on|period)$/]);
    if (date < 0) date = byData(v => parseDate(v));
    if (date < 0) continue;
    let desc = findCol(hdr, [/^description$/, /description/, /^payee$|payee/, /^merchant|merchant/, /^vendor|vendor|supplier/, /^name$/, /^(transaction )?details?$/, /narrative/, /^customer|customer/, /^item|product/, /^memo$/, /^transaction$/]);
    let amount = findCol(hdr, [/^amount$/, /^amount\b/, /amount$/, /^amt$/, /^total$/, /^total amount|^grand total/, /^net( amount| total)?$/, /^gross( sales| amount)?$/, /^price$|^cost$/]);
    const debit = findCol(hdr, [/^debits?$/, /debit/, /withdraw/, /money out|paid out/, /^charges?$/]);
    const credit = findCol(hdr, [/^credits?$/, /credit(?! card)/, /deposit/, /money in|paid in/, /^payments?$/]);
    const type = findCol(hdr, [/^type$/, /transaction type/, /^dr\/cr$|^cr\/dr$/]);
    const category = findCol(hdr, [/^category$/, /^categor/, /categor/, /^bucket$/, /^expense (type|category)$/, /^account( name)?$/, /^class$/]);
    const memoCol = findCol(hdr, [/^memo$/, /^notes?$/, /^purpose$/, /^comments?$/]);
    if (amount < 0 && debit < 0 && credit < 0) amount = byData(v => !parseDate(v) && parseAmount(v) != null && /^[-($\s]*[$£€]?\s*[\d,]+(\.\d{1,2})?\)?-?$/.test(String(v).trim()), [date]);
    if (desc < 0) desc = byData(v => /[a-z]/i.test(String(v ?? '')), [date, amount, category, memoCol]);
    if (desc < 0 || (amount < 0 && debit < 0 && credit < 0)) continue;
    map = { date, desc, amount, debit, credit, type, category: category === desc ? -1 : category, memo: memoCol === desc ? -1 : memoCol };
    start = h + 1;
  }
  if (!map) { map = guessColumns(rows); if (map) map = { type: -1, memo: -1, category: -1, debit: -1, credit: -1, ...map }; }
  if (!map) return { rows: [], hasDebitCredit: false, map: null, start: 0 };

  const out = [];
  for (const r of rows.slice(start)) {
    const date = parseDate(r[map.date]);
    if (!date) continue;
    let amount;
    if (map.amount >= 0 && r[map.amount] !== undefined && r[map.amount] !== '') {
      amount = parseAmount(r[map.amount]);
      const t = map.type >= 0 ? String(r[map.type] || '').toLowerCase() : '';
      if (amount !== null && amount > 0 && /^(debit|dr|withdrawal|sale|purchase)$/.test(t)) amount = -amount;
    } else if (map.debit >= 0 || map.credit >= 0) {
      const cr = parseAmount(r[map.credit]) || 0;
      const dr = parseAmount(r[map.debit]) || 0;
      amount = Math.round((Math.abs(cr) - Math.abs(dr)) * 100) / 100;
    } else amount = null;
    if (amount === null || amount === 0) continue;
    const memo = map.memo >= 0 ? String(r[map.memo] || '').trim() : '';
    const description = [map.desc >= 0 ? String(r[map.desc] || '') : '', memo].filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim() || '(no description)';
    const row = { date, description, amount };
    if (map.category >= 0 && String(r[map.category] || '').trim()) row.category = String(r[map.category]).trim().slice(0, 60);
    out.push(row);
  }
  return { rows: out, hasDebitCredit: map.amount < 0 && (map.debit >= 0 || map.credit >= 0), map, start };
}

// No header row: pick the date column, the amount column, and the wordiest column.
function guessColumns(rows) {
  const sample = rows.slice(0, 30);
  if (!sample.length) return null;
  const width = Math.max(...sample.map(r => r.length));
  const score = (i, fn) => sample.filter(r => fn(r[i])).length;
  let date = -1, amount = -1, desc = -1, best = 0;
  for (let i = 0; i < width; i++) if (score(i, v => parseDate(v)) > sample.length / 2) { date = i; break; }
  for (let i = width - 1; i >= 0; i--) {
    if (i === date) continue;
    if (score(i, v => /^[-($]*[\d,]+\.\d{2}\)?-?$/.test(String(v || '').trim())) > sample.length / 2) { amount = i; break; }
  }
  for (let i = 0; i < width; i++) {
    if (i === date || i === amount) continue;
    const len = sample.reduce((a, r) => a + String(r[i] || '').length, 0);
    if (len > best) { best = len; desc = i; }
  }
  if (date < 0 || amount < 0 || desc < 0) return null;
  return { date, desc, amount, debit: -1, credit: -1, type: -1 };
}

// OFX / QFX / QBO (SGML or XML flavours).
export function parseOFX(text) {
  const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&quot;/g, '"');
  const out = [];
  for (const block of text.split(/<STMTTRN>/i).slice(1)) {
    const get = tag => {
      const m = block.match(new RegExp('<' + tag + '>([^<\\r\\n]*)', 'i'));
      return m ? decode(m[1].trim()) : '';
    };
    const date = parseDate(get('DTPOSTED').slice(0, 8));
    const amount = parseAmount(get('TRNAMT'));
    const name = get('NAME'), memo = get('MEMO');
    const description = (name && memo && !name.includes(memo) && name.length < 20 ? `${name} ${memo}` : name || memo || get('PAYEE')).trim();
    if (date && amount) out.push({ date, description: description || '(no description)', amount });
  }
  return { rows: out, hasDebitCredit: true };
}

// PDF text fallback (used when Claude isn't configured). Works on most statements
// that print one transaction per line: "11/04 STARBUCKS #1234 SEATTLE 5.75".
export function parsePDFLines(lines) {
  const all = lines.join('\n');
  const yearMatch = all.match(/\b(20\d{2})\b/);
  const yearHint = yearMatch ? +yearMatch[1] : new Date().getFullYear();
  const AMT = String.raw`\(?-?\$?\s?[\d,]+\.\d{2}\)?-?(?:\s?CR)?`;
  const re = new RegExp(String.raw`^(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|[A-Z][a-z]{2}\.? \d{1,2}(?:, \d{4})?)\s+(?:(?:\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\s+)?(.+?)\s+(${AMT})(?:\s+(${AMT}))?$`);
  // "Checks paid" tables print two or three checks per row, side by side:
  // "07/09 204* 1,200.00 07/23 213* 3,000.00" (or number first, then date).
  // A * marks a gap in the check numbers. Each check becomes its own row.
  const D = String.raw`\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?`, N = String.raw`\d{2,7}\*?`;
  const GROUP = String.raw`(?:(${D})\s+(${N})|(${N})\s+(${D}))\s+(${AMT})`;
  const checkRow = new RegExp(String.raw`^(?:${GROUP}\s*)+$`);
  const groupRe = new RegExp(GROUP, 'g');
  const out = [];
  // Balance tables ("Daily ledger balance", "Balance summary") list a date and a balance,
  // often two or three per line. They aren't transactions: skip them until the next section.
  const BAL_HEAD = /\b(daily (ending |ledger |account )?balances?|ledger balances?|balance summary|daily balance summary|ending daily balance)\b/i;
  const SECTION = /\b(deposits|credits|withdrawals|debits|checks( paid)?|transactions|electronic|card (purchases|activity)|other (additions|subtractions)|fees)\b/i;
  // Bank statements print plain positive amounts under "Deposits" and "Withdrawals" headings:
  // the heading says which way the money went. Lines outside any such section go by their wording.
  const IN_HEAD = /\b(deposits|credits|additions|money in)\b/i;
  const OUT_HEAD = /\b(withdrawals|debits|subtractions|checks paid|purchases|fees|service charges|money out)\b/i;
  const IN_WORDS = /\b(deposit|incoming|wire in|wire from|credit|ref|refund|return(ed)?|reversal|interest paid|zelle from|transfer from|from savings)\b/i;
  const OUT_WORDS = /\b(purchase|purch|pur|debit|dbcrd|withdrawal|paymt|payment|pmt|fee|check|chk|zelle to|transfer to|to savings|atm)\b/i;
  // Always money out, even with "returned" or "deposit" in them: a bounced deposit, fees, money orders.
  const SURE_OUT = /\b(returned (check|chk|item|deposit)|deposited item returned|return(ed)? item|item returned|chargeback|nsf|fee|fees|service charge|money orders?|cashier'?s? check|official check)\b/i;
  let side = 0, decided = 0, signed = false;
  let inBalances = false, held = null;
  const startsWithDate = new RegExp(String.raw`^(\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|[A-Z][a-z]{2}\.? \d{1,2}(?:, \d{4})?)\s`);
  for (const raw of lines) {
    let line = raw.trim();
    // A description that wraps onto the next line, with the amount there:
    // "03/03/25 ZELLE PAYMENT TO JOHN SMITH" / "Conf# x8812 -500.00".
    if (held && !startsWithDate.test(line) && !line.match(re) && re.test(`${held} ${line}`)) line = `${held} ${line}`;
    held = null;
    if (startsWithDate.test(line) && !line.match(re) && !checkRow.test(line) && line.length < 200) held = line;
    if (BAL_HEAD.test(line)) { inBalances = true; continue; }
    if (inBalances) {
      if (SECTION.test(line) && /[a-z]{4,}/i.test(line.replace(BAL_HEAD, ''))) inBalances = false;
      else continue;
    }
    if (checkRow.test(line)) {
      for (const g of line.matchAll(groupRe)) {
        const date = parseDate(g[1] || g[4], yearHint);
        const no = (g[2] || g[3]).replace(/\*$/, '');
        const amount = parseAmount(g[5]);
        if (date && amount) out.push({ date, description: `CHECK ${no}`, amount: -Math.abs(amount) }); // a paid check is money out
      }
      continue;
    }
    const m = line.match(re);
    if (!m) {
      // A section heading ("Deposits and Other Credits", "Withdrawals and Other Debits").
      if (!startsWithDate.test(line) && line.length < 80 && !/\d[\d,]*\.\d{2}/.test(line)) {
        const i = IN_HEAD.test(line), o = OUT_HEAD.test(line);
        if (i !== o) side = i ? 1 : -1;
        else if (i && o) side = 0; // "Deposits and withdrawals": both, so go by each line's wording
      }
      continue;
    }
    const date = parseDate(m[1], yearHint);
    let amount = parseAmount(m[3]);
    if (/CR$/i.test(m[3]) && amount > 0) amount = -amount; // card credit, flipped later with the rest
    if (/^\(|-/.test(m[3].trim())) signed = true; // the statement prints its own minus signs
    else if (amount > 0) {
      const d = m[2];
      const way = side || (SURE_OUT.test(d) ? -1 : IN_WORDS.test(d) ? 1 : OUT_WORDS.test(d) ? -1 : 0);
      if (way) { amount = way * amount; decided++; }
    }
    let description = m[2].replace(/\s+/g, ' ').trim();
    if (/^\d{2,7}\*?$/.test(description)) description = `CHECK ${description.replace(/\*$/, '')}`; // a bare check number
    else if (!/[a-z]{2,}/i.test(description)) continue; // only numbers and dates: a balance or a summary line, not a transaction
    if (!date || !amount || /balance|total|subtotal/i.test(description)) continue;
    out.push({ date, description, amount });
  }
  // Directions worked out for most lines: use them as read (no flipping the whole file).
  const sure = !signed && out.length > 0 && decided / out.length >= 0.5;
  return { rows: out, hasDebitCredit: sure || (signed && out.some(r => r.amount > 0) && out.some(r => r.amount < 0)), stated: statedBalances(lines) };
}

// What a statement says about itself, read from its text: the period it covers
// ("Statement Period 01/01/2025 - 01/31/2025", "January 1, 2025 through January 31, 2025")
// and the last 4 digits of the account number ("Account Number: XXXXXX1234", "ending in 1234").
const SDATE = String.raw`(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2,8}\.? \d{1,2},? \d{4})`;
export function statementInfo(lines) {
  const head = (lines || []).slice(0, 120).map(String);
  const text = head.join('\n');
  let from = null, to = null;
  const span = new RegExp(`(${SDATE})\\s*(?:-|–|—|to|through|thru)\\s*(${SDATE})`, 'i');
  const labelled = head.find(l => /\b(statement period|for the period|period covered|statement dates?|period|covering|beginning|from)\b/i.test(l) && span.test(l)) || head.find(l => span.test(l));
  if (labelled) {
    const m = labelled.match(span);
    from = parseDate(m[1]); to = parseDate(m[2]);
  }
  if (!from || !to) {
    const on = re => { const m = text.match(new RegExp(`${re}[^\\n]*?\\bon\\s+(${SDATE})`, 'i')); return m ? parseDate(m[m.length - 1]) : null; };
    from = on(String.raw`\b(beginning|opening|previous|starting) balance`); to = on(String.raw`\b(ending|closing|new) balance`);
  }
  // A real period runs forward and is at most about a quarter long.
  if (!from || !to || to < from || (Date.parse(to) - Date.parse(from)) / 864e5 > 100) from = to = null;
  let last4 = null;
  for (const l of head) {
    const m = l.match(/\b(?:account|acct|card)\b[^\n]{0,40}?(?:ending(?: in)?|#|no\.?|number|:)\s*[:#]?\s*(?:[x*•.\-\s]*)(\d[\d\s-]{2,20}\d)\b/i)
      || l.match(/\b(?:ending in|ends in)\s*(\d{4})\b/i) || l.match(/[x*•]{3,}\s?(\d{4})\b/i);
    if (m) { const d = m[1].replace(/\D/g, ''); if (d.length >= 4) { last4 = d.slice(-4); break; } }
  }
  return { from, to, last4 };
}

// The statement's own starting and ending balance ("Beginning balance on 11/01 $5,000.00",
// "New balance $1,234.56"), used to check that what was read adds up.
export function statedBalances(lines) {
  const AMT = /\(?-?\$?\s?[\d,]+\.\d{2}\)?-?/;
  const find = re => {
    for (const raw of lines) {
      const m = String(raw).match(re);
      if (!m) continue;
      const a = String(raw).slice(m.index + m[0].length).match(AMT);
      if (a) return parseAmount(a[0]);
    }
    return null;
  };
  const begin = find(/\b(beginning|opening|previous|starting|prior)\s+(statement\s+|account\s+)?balance\b|\bbalance (forward|last statement)\b/i);
  const end = find(/\b(ending|closing|new)\s+(statement\s+|account\s+)?balance\b/i);
  return begin === null || end === null ? null : { begin, end };
}

// Does starting balance + what was read = ending balance? Card statements run the other
// way (purchases raise the balance owed), so either direction counts.
export function balanceCheck(stated, net) {
  if (!stated || !Number.isFinite(stated.begin) || !Number.isFinite(stated.end)) return null;
  const r = n => Math.round(n * 100) / 100;
  const want = r(stated.end - stated.begin);
  const off = Math.min(Math.abs(r(want - net)), Math.abs(r(want + net)));
  return { begin: stated.begin, end: stated.end, change: want, read: r(net), ok: off < 0.01, off: r(off) };
}

export async function pdfToLines(buffer) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: true, isEvalSupported: false }).promise;
  const lines = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const byY = new Map();
    for (const it of content.items) {
      if (!it.str || !it.str.trim()) continue;
      const y = Math.round(it.transform[5] / 2) * 2;
      if (!byY.has(y)) byY.set(y, []);
      byY.get(y).push({ x: it.transform[4], s: it.str });
    }
    [...byY.entries()].sort((a, b) => b[0] - a[0]).forEach(([, items]) => {
      lines.push(items.sort((a, b) => a.x - b.x).map(i => i.s.trim()).join(' ').replace(/\s+/g, ' '));
    });
  }
  await (doc.destroy?.() ?? doc.cleanup?.());
  return lines;
}

// Card statements usually list charges as positive numbers. If most rows are
// positive and there are no separate debit/credit columns, guess "flip".
export function guessFlip(rows, hasDebitCredit) {
  if (hasDebitCredit || !rows.length) return false;
  const pos = rows.filter(r => r.amount > 0).length;
  return pos / rows.length > 0.6;
}
