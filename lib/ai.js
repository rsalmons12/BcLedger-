// Optional Claude features: reading PDF statements and sorting transactions the
// keyword rules couldn't place. Everything else works without an API key.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';

let client = null;
export function aiEnabled() {
  if (process.env.LEDGER_DISABLE_AI === '1') return false;
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  // A browser sign-in from `ant auth login` leaves a profile here; the SDK picks it up.
  return fs.existsSync(path.join(os.homedir(), '.config', 'anthropic'));
}
function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

const Extracted = z.object({
  transactions: z.array(z.object({
    date: z.string().describe('YYYY-MM-DD'),
    description: z.string(),
    amount: z.number().describe('Negative for money leaving the account, positive for money coming in'),
    payee: z.string().describe('For a check whose image is in the statement: the "Pay to the order of" name; otherwise empty'),
  })),
  beginning_balance: z.number().nullable().describe('The statement\'s beginning/previous balance as printed, or null'),
  ending_balance: z.number().nullable().describe('The statement\'s ending/new balance as printed, or null'),
});

// Reads a PDF statement directly (Claude sees the layout, not just the text).
export async function extractFromPDF(buffer, filename) {
  const response = await getClient().messages.parse({
    model: MODEL,
    max_tokens: 32000,
    output_config: { effort: 'low', format: zodOutputFormat(Extracted) },
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } },
        {
          type: 'text',
          text: `This is a bank or credit card statement (file: ${filename}). List every individual transaction in it.
- Use the transaction date in YYYY-MM-DD. Infer the year from the statement period.
- Keep the description as printed (merchant name and any reference text), on one line.
- amount: negative when money left the account (purchases, withdrawals, fees, payments made), positive when money came in (deposits, refunds, credits). On a credit card statement, purchases are negative and payments to the card are positive.
- Skip balances, subtotals, summaries, interest-rate tables and anything that isn't a single transaction.
- "Checks paid" tables often print two or three checks per row: list each check separately, described as "CHECK <number>".
- Many statements include pictures of the paid checks. For each check, read the handwritten or printed "Pay to the order of" name from its picture (match it by check number and amount) and give it as payee. Leave payee empty when there is no picture or it can't be read; never guess.
- Also give the statement's beginning (previous) and ending (new) balance exactly as printed, or null if it has none.`,
        },
      ],
    }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) {
    throw new Error('Claude could not read this statement.');
  }
  const o = response.parsed_output;
  const stated = Number.isFinite(o.beginning_balance) && Number.isFinite(o.ending_balance) ? { begin: o.beginning_balance, end: o.ending_balance } : null;
  return { rows: o.transactions, stated };
}

const Sorted = z.object({
  results: z.array(z.object({ id: z.number(), category: z.string() })),
});

// items: [{description, amount}] — returns a category name per item (same order), or null.
export async function categorizeWithClaude(items, categories, kind = 'personal') {
  const allowed = categories.filter(c => c !== 'Uncategorized');
  const out = new Array(items.length).fill(null);
  for (let start = 0; start < items.length; start += 150) {
    const batch = items.slice(start, start + 150);
    const lines = batch.map((t, i) => `${i}\t${t.amount.toFixed(2)}\t${t.description}`).join('\n');
    const response = await getClient().messages.parse({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'low', format: zodOutputFormat(Sorted) },
      messages: [{
        role: 'user',
        content: `${kind === 'business'
          ? 'Sort these small-business bank and card transactions into bookkeeping categories (they feed a Schedule C).'
          : 'Sort these personal bank transactions into budget categories.'}

Categories (use one of these names exactly): ${allowed.join(', ')}

Negative amounts are money out, positive are money in. Use "Transfers" for moves between the person's own accounts and credit card payments${kind === 'business' ? '; "Owner draw" for money the owner took out for personal use; "Charitable donations" for gifts to churches, charities and non-profits; "Loans to others" for money lent to another person or business and their repayments; "Loans received" for money borrowed and paying back the principal' : ''}. If you genuinely can't tell, use "Uncategorized".

Each line is: id<TAB>amount<TAB>description
${lines}`,
      }],
    });
    if (response.stop_reason === 'refusal' || !response.parsed_output) continue;
    for (const r of response.parsed_output.results) {
      if (r.id >= 0 && r.id < batch.length) {
        const cat = categories.find(c => c.toLowerCase() === String(r.category).toLowerCase());
        out[start + r.id] = cat && cat !== 'Uncategorized' ? cat : null;
      }
    }
  }
  return out;
}

// Deciding the open write-off questions for a whole year, the way a careful tax preparer
// would for a Schedule C, so the owner doesn't have to.
const Decisions = z.object({
  results: z.array(z.object({
    id: z.number().int(),
    verdict: z.enum(['yes', 'partly', 'no']),
    percent: z.number().describe('Deductible share, 0 to 100'),
    reason: z.string().describe('One short plain sentence'),
  })),
});

export async function decideWriteOffs(items, business = {}) {
  const out = new Array(items.length).fill(null);
  for (let start = 0; start < items.length; start += 60) {
    const batch = items.slice(start, start + 60);
    const lines = batch.map((t, i) => `${i}\t${t.date}\t${Number(t.amount).toFixed(2)}\t${t.category}\t${t.payee ? `${t.payee} / ` : ''}${t.description}${t.note ? ` (owner's note: ${t.note})` : ''}\t${t.why}`).join('\n');
    const response = await getClient().messages.parse({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: zodOutputFormat(Decisions) },
      messages: [{
        role: 'user',
        content: `You are preparing the Schedule C for a US small business${business.name ? ` called "${business.name}"` : ''}${business.industry ? ` (${business.industry})` : ''}.
The owner wants you to decide, not to be told to ask someone. For each expense below, decide how much is deductible as a business expense,
choosing the treatment a careful tax preparer would most likely take from what is shown. Rules to follow:
- Income tax payments (IRS 1040/estimated, state income tax): no.
- Fines and penalties: no. Charitable donations from a sole proprietorship: no (they go on the personal return).
- Loan payments: no for the principal. If it's clearly interest only, yes.
- Equipment, computers, vehicles, machinery: yes, 100% (expensed under Section 179 / de minimis / bonus depreciation).
- Groceries, personal care, entertainment, clothing, family, pets, medical: no unless the description or category clearly shows a business use (food for a restaurant, supplies for a salon, etc.); then yes.
- Things the business plainly uses: yes. Mixed-use items: partly, with a sensible percent.
Give one short plain reason each.

Each line is: id<TAB>date<TAB>amount<TAB>category<TAB>description<TAB>why it was flagged
${lines}`,
      }],
    });
    if (response.stop_reason === 'refusal' || !response.parsed_output) continue;
    for (const r of response.parsed_output.results) {
      if (r.id < 0 || r.id >= batch.length) continue;
      const pct = Math.min(100, Math.max(0, Math.round(r.percent)));
      const k = r.verdict === 'no' || pct === 0 ? 'no' : r.verdict === 'yes' || pct === 100 ? 'yes' : pct === 50 ? 'half' : 'part';
      out[start + r.id] = { k, share: k === 'yes' ? 1 : k === 'no' ? 0 : pct / 100, by: 'claude', why: String(r.reason).slice(0, 300) };
    }
  }
  return out;
}

// Receipts and checks: photos (jpeg/png/gif/webp) or PDFs.
const ReadDoc = z.object({
  kind: z.enum(['receipt', 'check', 'document']),
  vendor: z.string().describe('Store, payee or company name; empty if none'),
  date: z.string().describe('YYYY-MM-DD, or empty if not shown'),
  total: z.number().describe('Total paid / check amount as a positive number; 0 if none'),
  check_number: z.string().describe('Check number if this is a check, else empty'),
  memo: z.string().describe('Check memo line, or a few words on what was bought'),
  category_hint: z.string().describe('One of the categories given, or empty'),
});
const IMAGE = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
export const canRead = mime => IMAGE.includes(mime) || mime === 'application/pdf';

export async function readDocument(buffer, mime, categories = []) {
  const source = { type: 'base64', media_type: mime, data: buffer.toString('base64') };
  const response = await getClient().messages.parse({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: zodOutputFormat(ReadDoc) },
    messages: [{
      role: 'user',
      content: [
        mime === 'application/pdf' ? { type: 'document', source } : { type: 'image', source },
        { type: 'text', text: `This was uploaded to a bookkeeping app. Say whether it is a receipt, a check (or check image), or another document, and read the key fields.
For a check: vendor is the payee ("Pay to the order of"), total is the amount, and give the check number and memo.
For a receipt: vendor is the store, total is the final amount paid including tax and tip.
category_hint should be one of: ${categories.join(', ')}` },
      ],
    }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) throw new Error('Claude could not read this file.');
  const out = response.parsed_output;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) out.date = '';
  if (!categories.includes(out.category_hint)) out.category_hint = '';
  return out;
}
