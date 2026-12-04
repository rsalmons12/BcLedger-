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
  })),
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
- Skip balances, subtotals, summaries, interest-rate tables and anything that isn't a single transaction.`,
        },
      ],
    }],
  });
  if (response.stop_reason === 'refusal' || !response.parsed_output) {
    throw new Error('Claude could not read this statement.');
  }
  return response.parsed_output.transactions;
}

const Sorted = z.object({
  results: z.array(z.object({ id: z.number(), category: z.string() })),
});

// items: [{description, amount}] — returns a category name per item (same order), or null.
export async function categorizeWithClaude(items, categories) {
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
        content: `Sort these personal bank transactions into budget categories.

Categories (use one of these names exactly): ${allowed.join(', ')}

Negative amounts are money out, positive are money in. Use "Transfers" for moves between the person's own accounts and credit card payments. If you genuinely can't tell, use "Uncategorized".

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
