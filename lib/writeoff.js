// "Could this be a write-off?" A plain-language first answer for each transaction in a
// business's books, from its category, amount and description. It's a guide for the owner
// and a flag list for the accountant, not tax advice.
import { normalize, categorize } from './categorize.js';

const LABEL = {
  yes: 'Write-off', half: '50% write-off', part: 'Partly a write-off', no: 'Not a write-off', maybe: 'Needs a decision',
  personal: 'Could be personal', na: 'Not an expense', income: 'Income', sort: 'Sort first',
};
export const WRITEOFF_LABELS = LABEL;

const FINE = /\b(fines?|penalty|penalties|citation|parking ticket|traffic ticket|court costs?)\b/;
const INCOME_TAX = /\b(irs|usataxpymt|us treasury|1040 ?es|1040|estimated tax|est tax|franchise tax bd|ftb|state income tax|income tax)\b/;
const LOAN = /\b(loan|sba|lending|kabbage|ondeck|on deck|bluevine|fundbox|mortgage|financing|auto finance|ally auto|toyota financial|ford credit|gm financial)\b/;
const CHARITY = /\b(donation|donate|charity|charitable|church|foundation|gofundme|red cross|united way|salvation army|tithe)\b/;
const EQUIPMENT = /\b(computer|laptop|macbook|imac|dell|lenovo|apple store|equipment|machinery|machine|truck|vehicle|trailer|tractor|forklift|furniture|tools?|generator|camera|printer|server)\b/;
// Personal-looking spending (from the household keyword list). Shopping is left out:
// Amazon, Home Depot and Staples are everyday business suppliers.
const PERSONALISH = { Groceries: 'groceries', 'Personal care': 'personal care', Entertainment: 'entertainment', 'Kids & pets': 'kids or pets', Health: 'medical', 'Gifts & donations': 'a gift or donation' };
const DEPRECIABLE = new Set(['Supplies', 'Office expense', 'Other expenses', 'Large items to sort']);
const SORT = new Set(['Uncategorized', 'Checks & payments to review', 'Large items to sort']);

const out = (k, why) => ({ k, label: LABEL[k], why });

// t: {description, payee, amount, category, guess}; cat: {kind, tax_line} for t.category.
// Returns null for personal books (nothing there is a business write-off).
export function writeOff(t, cat, bookKind = 'business') {
  if (bookKind === 'personal') return null;
  const first = firstAnswer(t, cat);
  // A decision (Claude's or the owner's) settles the open questions.
  const d = t.wo_decision;
  if (d && DECISIONS.has(d.k) && ['maybe', 'personal', 'yes', 'half', 'no'].includes(first.k)) {
    const share = d.k === 'yes' ? 1 : d.k === 'half' ? 0.5 : d.k === 'no' ? 0 : Math.min(1, Math.max(0, Number(d.share) || 0));
    const label = d.k === 'part' ? `${Math.round(share * 100)}% write-off` : LABEL[d.k];
    return { k: d.k, label, why: `${d.by === 'you' ? 'You decided' : 'Claude decided'}: ${d.why || label}.`.replace(/\.\.$/, '.'), share, by: d.by };
  }
  return { ...first, share: SHARE[first.k] ?? null };
}
const DECISIONS = new Set(['yes', 'half', 'part', 'no']);
const SHARE = { yes: 1, half: 0.5, no: 0 };
// Questions still open: nobody has decided these yet.
export const OPEN = new Set(['maybe', 'personal']);

function firstAnswer(t, cat) {
  const amount = Number(t.amount);
  const kind = cat?.kind || 'spend';
  const n = normalize(`${t.payee || ''} ${t.description || ''}`);
  const big = amount <= -2500;

  if (t.category === 'Credit card payments' || t.category === 'Transfers') return out('na', 'Money moving between your own accounts. The purchases themselves are what count.');
  if (t.category === 'Owner draw') return out('no', 'Money you paid yourself is not a business expense.');
  if (t.category === 'Charitable donations') return out('na', amount < 0
    ? 'A donation is not a business expense on Schedule C. It can still lower your taxes on your personal return (if you itemize), or through your K-1 for an S-corp or partnership. Keep the receipt; gifts of $250 or more need a written thank-you letter from the charity.'
    : 'Money back from a donation.');
  if (t.category === 'Loans to others') return out('na', amount < 0
    ? 'Money you lent is not an expense: it is still yours, owed back to you. Interest they pay you is Other income. If it is never repaid, your CPA may be able to deduct it as a bad debt.'
    : 'A loan being paid back to you is not income. Any interest on top of it is Other income.');
  if (t.category === 'Loans received') return out('na', amount > 0
    ? 'Money you borrowed is not income.'
    : 'Paying back the amount you borrowed is not an expense. The interest part is: file that under Interest.');
  if (t.category === 'Property & equipment purchases') return out('na', amount < 0
    ? 'Buying property, a vehicle or equipment is not written off like an everyday expense. Your CPA depreciates it over several years, or may deduct most of it this year (Section 179 or bonus depreciation). Land is never depreciated. Keep the closing statement or bill of sale.'
    : 'Money from selling property or equipment is not ordinary income: your CPA works out the gain or loss.');
  if (t.category === 'Deposits & escrow') return out('na', amount < 0
    ? 'A deposit or money held in escrow is still yours, so it is not an expense. If it is later used up (for example, put toward rent or a purchase), file it then.'
    : 'A deposit or escrow coming back to you is not income.');
  if (kind === 'income') return out('income', 'Counts as business income.');
  if (kind === 'transfer') return out('na', 'Not income or an expense.');
  if (amount > 0) return out('na', 'Money back (a refund or credit): it lowers that expense.');
  if (SORT.has(t.category)) {
    if (t.category === 'Large items to sort' && t.guess && !SORT.has(t.guess)) return out('sort', `Ledger's guess is ${t.guess}. Sort it to be sure; over $2,500 may be equipment to depreciate.`);
    return out('sort', 'Pick a category first; most business costs are write-offs.');
  }
  if (FINE.test(n)) return out('no', 'Fines and penalties are not deductible.');
  if (CHARITY.test(n)) return out('no', "Charity isn't a business write-off. It may count on your personal return.");
  if (INCOME_TAX.test(n)) return out('maybe', "If this is income tax (estimated or 1040 payments), it isn't a write-off. Payroll, sales and property taxes and licenses are.");
  if (LOAN.test(n) && t.category !== 'Interest') return out('maybe', 'A loan payment: only the interest part is a write-off. The rest pays down the loan.');
  if (t.category === 'Meals') return out('half', 'Business meals count at 50%. Note who it was with and why.');
  if (big && (DEPRECIABLE.has(t.category) || EQUIPMENT.test(n))) {
    return out('maybe', 'Over $2,500 and may be equipment. It may have to be depreciated, though Section 179 or bonus depreciation usually lets you write it all off this year.');
  }
  const personal = PERSONALISH[categorize(t.description || '', amount, [])];
  if (personal) return out('personal', `Looks like ${personal}. Only a write-off if it was for the business; keep the receipt and a note.`);
  if (t.category === 'Car & truck') return out('yes', 'Write-off for the business share of driving. Keep a mileage log.');
  if (t.category === 'Phone & internet') return out('yes', 'Write-off for the business share of the bill.');
  if (cat?.tax_line) return out('yes', `Business expense: Schedule C ${cat.tax_line.replace(/^Line /, 'line ')}.`);
  return out('maybe', 'This category is not on a Schedule C line, so it needs a decision.');
}
