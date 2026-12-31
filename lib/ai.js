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
// Whether Claude answered the last time it was asked. When it can't (no credit, a bad key),
// Ledger quietly falls back to its simple rules, so the page needs to say so.
let health = { ok: null, message: '' };
export const aiProblem = () => (aiEnabled() && health.ok === false ? health.message : null);
function getClient() {
  if (!client) {
    client = new Anthropic();
    const stream = client.messages.stream.bind(client.messages);
    // Only parse is wrapped: the SDK's own streaming uses messages.create inside, unchanged.
    for (const m of ['parse']) {
      const call = client.messages[m].bind(client.messages);
      client.messages[m] = async (params, opts) => {
        try {
          // The SDK refuses a non-streamed request that allows a long answer (over ~21,000 tokens),
          // before sending it. Stream those; the final message is parsed the same way.
          const r = params.max_tokens > 16000 ? await stream(params, opts).finalMessage() : await call(params, opts);
          health = { ok: true, message: '' }; return r;
        } catch (e) {
          if (e instanceof Anthropic.AnthropicError) health = { ok: false, message: aiErrorMessage(e) || `Claude couldn’t be asked: ${e.message}` };
          throw e;
        }
      };
    }
  }
  return client;
}
// A one-token request, so a big job stops at once with the real reason if Claude can't answer.
export async function aiReady() {
  await getClient().messages.parse({ model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] });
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
  results: z.array(z.object({
    id: z.number(),
    category: z.string(),
    sure: z.boolean().describe('true only if the description plainly shows what it is, or it matches how the owner already files this place'),
  })),
});

// items: [{description, amount}] — returns { category, sure } per item (same order), or null.
// ctx: { business: {name, industry, entity, notes}, examples: [[place, category]], rules: [[pattern, category]] }
// Claude is told how this owner already files things, and only "sure" answers are filed;
// the rest come back as suggestions for the owner to confirm.
export async function categorizeWithClaude(items, categories, kind = 'personal', ctx = {}) {
  const allowed = categories.filter(c => c !== 'Uncategorized');
  const out = new Array(items.length).fill(null);
  const b = ctx.business || {};
  const about = kind === 'business' ? [
    b.name && `Business: ${b.name}.`, b.industry && `What it does: ${b.industry}.`, b.entity && `Files as: ${b.entity}.`,
    b.notes && `The owner's notes: ${String(b.notes).slice(0, 800)}`,
  ].filter(Boolean).join('\n') : '';
  const examples = (ctx.examples || []).slice(0, 150).map(([p, c]) => `${p} -> ${c}`).join('\n');
  const rules = (ctx.rules || []).slice(0, 100).map(([p, c]) => `"${p}" -> ${c}`).join('\n');
  for (let start = 0; start < items.length; start += 150) {
    const batch = items.slice(start, start + 150);
    const lines = batch.map((t, i) => `${i}\t${t.amount.toFixed(2)}\t${t.description}`).join('\n');
    const response = await getClient().messages.parse({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: zodOutputFormat(Sorted) },
      messages: [{
        role: 'user',
        content: `${kind === 'business'
          ? 'You are the bookkeeper for this small business. Sort these bank and card transactions into its bookkeeping categories (they feed its tax return). Getting them right matters: these are the owner\'s real books.'
          : 'Sort these personal bank transactions into budget categories.'}
${about ? `\n${about}\n` : ''}
Categories (use one of these names exactly): ${allowed.join(', ')}

Rules:
- Negative amounts are money out, positive are money in.
- "Transfers" is for moves between the owner's own accounts and credit card payments${kind === 'business' ? '; "Owner draw" for money the owner took out for personal use; "Sales" only for customers paying the business (not loans, refunds, owner money put in, or money held for someone else)' : ''}.
- The owner files DoorDash orders as Supplies.
- Buying property, buildings, land, vehicles or equipment is "Property & equipment purchases" (not an expense); security deposits and money put in escrow are "Deposits & escrow"; use them only if they are in the list.
- Follow how the owner already files things (below) over your own judgment.
- Set sure=false when the description doesn't show what it is (a bare "DEBIT", "DEPOSIT", a card number, a person's name with no context) or two categories could fit. Still give your best guess as category.
${rules ? `\nThe owner's own rules (place -> category):\n${rules}\n` : ''}${examples ? `\nHow the owner has filed places before (place -> category):\n${examples}\n` : ''}
Each line is: id<TAB>amount<TAB>description
${lines}`,
      }],
    });
    if (response.stop_reason === 'refusal' || !response.parsed_output) continue;
    for (const r of response.parsed_output.results) {
      if (r.id >= 0 && r.id < batch.length) {
        const cat = categories.find(c => c.toLowerCase() === String(r.category).toLowerCase());
        out[start + r.id] = cat && cat !== 'Uncategorized' ? { category: cat, sure: r.sure === true } : null;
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

// When a call to Claude fails, say why in words the owner can act on, instead of a
// generic server error. Returns null for errors that didn't come from the Claude API.
export function aiErrorMessage(err) {
  if (!(err instanceof Anthropic.APIError)) return null;
  const msg = String(err.error?.error?.message || err.message || '');
  const s = err.status;
  if (err instanceof Anthropic.APIConnectionError) return 'Ledger could not reach Claude just now. Try again in a minute.';
  if (s === 401) return 'Claude turned down the API key. On Render, check ANTHROPIC_API_KEY on the ledger service: the whole key, with no spaces. If it was deleted or expired, make a new one in the Anthropic console.';
  if (s === 403) return 'This API key is not allowed to use Claude. Check the key\'s permissions in the Anthropic console.';
  if (/credit balance/i.test(msg) || s === 402) return 'Your Anthropic account is out of credit. Add credit in the Anthropic console under Billing, then try again.';
  if (s === 404 || /model/i.test(msg) && s === 400) return 'The Claude model Ledger asked for isn\'t available to this account. Check CLAUDE_MODEL on Render, or remove it to use the default.';
  if (s === 429) return /spend|limit/i.test(msg) && !/rate/i.test(msg)
    ? 'Your Anthropic account hit its spending limit. Raise it in the Anthropic console, then try again.'
    : 'Claude is getting too many requests from this account right now. Wait a minute and try again.';
  if (s === 529 || s >= 500) return 'Claude is busy right now. Try again in a few minutes.';
  return `Claude couldn't do this: ${msg.slice(0, 200) || `error ${s}`}`;
}

// "Have Claude check everything": a careful second look over a year of books, the way a CPA or
// an IRS examiner would. Lines are grouped summaries (G…), single big items (T…) and possible
// duplicates (D…); every finding points back at the lines it is about.
const Review = z.object({
  findings: z.array(z.object({
    severity: z.enum(['high', 'medium', 'low']),
    kind: z.enum(['wrong_category', 'risk', 'duplicate', 'missing', 'tax']),
    title: z.string().describe('A short plain headline, under 90 characters'),
    detail: z.string().describe('Two or three plain sentences: what looks wrong, why it matters, what to do'),
    refs: z.array(z.string()).describe('The line ids this is about, like G12, T3 or D1; empty if it is about the books as a whole'),
    suggested_category: z.string().describe('For wrong_category: exactly one of the categories given; otherwise empty'),
  })),
});

export async function reviewBooks({ facts, lines, categories, business = {} }) {
  const response = await getClient().messages.parse({
    model: MODEL,
    max_tokens: 20000,
    output_config: { effort: 'medium', format: zodOutputFormat(Review) },
    messages: [{
      role: 'user',
      content: `You are a careful CPA doing a year-end review of a US small business's books${business.name ? ` for "${business.name}"` : ''}${business.industry ? ` (${business.industry})` : ''}${business.entity ? `, filed as: ${business.entity}` : ''}.
The owner wants a short list of what to fix before filing, most important first. Look for:
- wrong_category: spending or income in a category that doesn't fit what it plainly is (a restaurant in Supplies, a loan or transfer from the owner counted as Sales, owner draws or personal spending counted as business expenses, sales tax or income tax payments as expenses, equipment in Supplies). Give suggested_category, exactly one of: ${categories.join(', ')}.
  Note: this owner has said DoorDash orders are supplies for the business; don't flag those.
- risk: what an IRS examiner would question: large round cash or transfers with no explanation, big personal-looking spending, payments to the owner, large "Uncategorized" or "Large items to sort" amounts, income that looks too low or too high, meals or vehicle costs that look high, contractors paid a lot without a 1099.
- duplicate: the D lines are the same amount, date and description twice; say whether it is likely a real duplicate.
- missing: gaps the facts show (missing statement months, missing W-9s, no owner draws recorded while the owner was clearly paid, and so on).
- tax: anything else that changes the tax bill (a sale of property, pass-through money, interest that should be split from loan principal).
Rules: only flag what the lines or facts actually show; never invent amounts. Don't flag things that are fine. At most 25 findings. Categories of kind "transfer" are not counted as income or spending; money correctly filed there is fine unless it plainly isn't a transfer.

FACTS
${facts}

LINES (id, category, then details; negative amounts are money out)
${lines}`,
    }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) throw Object.assign(new Error('Claude could not finish the check. Try again.'), { status: 502, expose: true });
  return response.parsed_output.findings.slice(0, 25);
}
