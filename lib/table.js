// Reading and writing spreadsheets: CSV, TSV and Excel in; CSV and Excel out.
import path from 'node:path';
import { parseCSVText, xlsxToRows } from './parse.js';

export const isXLSX = (buf, name = '') => /\.xlsx$/i.test(name) || buf.subarray(0, 2).toString() === 'PK';

// Any spreadsheet file → rows of strings.
export async function readTable(buffer, filename = '') {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.xls') throw Object.assign(new Error('Old .xls files can’t be read. Open it in Excel and save as .xlsx or .csv.'), { status: 400, expose: true });
  if (isXLSX(buffer, filename)) return xlsxToRows(buffer);
  return parseCSVText(buffer.toString('utf8').replace(/^﻿/, ''));
}

// Find the header row and the column for each field.
// spec: { field: [regex, ...] } in priority order; `required` fields must be found.
export function mapColumns(rows, spec, required) {
  for (let h = 0; h < Math.min(rows.length, 15); h++) {
    const hdr = rows[h].map(x => String(x).toLowerCase().trim());
    const cols = {}, used = new Set();
    for (const [field, pats] of Object.entries(spec)) {
      cols[field] = -1;
      for (const re of pats) {
        const i = hdr.findIndex((x, j) => !used.has(j) && re.test(x));
        if (i >= 0) { cols[field] = i; used.add(i); break; }
      }
    }
    if (typeof required === 'function' ? required(cols) : required.every(f => cols[f] >= 0)) return { start: h + 1, cols, header: rows[h] };
  }
  return null;
}

// required: field names that must all be found, or a test of the found columns.
// sheets: [{ name, columns: [{ header, key, width, money, date }], rows: [obj], totals: { key: value } }]
export async function sendXLSX(res, filename, sheets) {
  const buf = await buildXLSX(sheets);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w .-]+/g, '_')}"`);
  res.send(buf);
}

export async function buildXLSX(sheets) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Ledger';
  for (const s of sheets) {
    const ws = wb.addWorksheet(String(s.name).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = s.columns.map(c => ({ header: c.header, key: c.key, width: c.width || (c.money ? 14 : 18) }));
    for (const row of s.rows) {
      const r = ws.addRow(Object.fromEntries(s.columns.map(c => {
        let v = row[c.key];
        if (c.date && /^\d{4}-\d{2}-\d{2}$/.test(String(v))) v = new Date(v + 'T00:00:00Z');
        // Text that starts like a formula stays text.
        if (typeof v === 'string' && /^[=+\-@]/.test(v)) v = "'" + v;
        return [c.key, v];
      })));
      if (row._bold) r.font = { bold: true };
    }
    s.columns.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      if (c.money) col.numFmt = '"$"#,##0.00;[Red]-"$"#,##0.00';
      if (c.date) col.numFmt = 'mmm d, yyyy';
    });
    const head = ws.getRow(1);
    head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF111111' } };
    if (s.rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: s.columns.length } };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
