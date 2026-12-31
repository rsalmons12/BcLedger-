// Built-in categories and the keyword rules that file transactions into them.
// Your own rules (from the Rules panel, or learned when you re-file a
// transaction) always win over these.

export const DEFAULT_CATEGORIES = [
  ['Income', 'income'],
  ['Groceries', 'spend'],
  ['Dining', 'spend'],
  ['Transport', 'spend'],
  ['Shopping', 'spend'],
  ['Housing', 'spend'],
  ['Utilities', 'spend'],
  ['Subscriptions', 'spend'],
  ['Health', 'spend'],
  ['Travel', 'spend'],
  ['Entertainment', 'spend'],
  ['Insurance', 'spend'],
  ['Personal care', 'spend'],
  ['Kids & pets', 'spend'],
  ['Education', 'spend'],
  ['Gifts & donations', 'spend'],
  ['Fees & interest', 'spend'],
  ['Taxes', 'spend'],
  ['Cash', 'spend'],
  ['Transfers', 'transfer'],
  ['Credit card payments', 'transfer'],
  ['Checks & payments to review', 'spend'],
  ['Large items to sort', 'spend'],
  ['Uncategorized', 'spend'],
];

// Business books use IRS Schedule C lines so the P&L doubles as a tax summary.
// [name, kind, tax line]
export const BUSINESS_CATEGORIES = [
  ['Sales', 'income', 'Line 1: Gross receipts or sales'],
  ['Other income', 'income', 'Line 6: Other income'],
  ['Advertising', 'spend', 'Line 8: Advertising'],
  ['Car & truck', 'spend', 'Line 9: Car and truck expenses'],
  ['Contract labor', 'spend', 'Line 11: Contract labor'],
  ['Insurance', 'spend', 'Line 15: Insurance (other than health)'],
  ['Interest', 'spend', 'Line 16b: Interest (other)'],
  ['Legal & professional', 'spend', 'Line 17: Legal and professional services'],
  ['Office expense', 'spend', 'Line 18: Office expense'],
  ['Rent or lease', 'spend', 'Line 20b: Rent or lease (other business property)'],
  ['Repairs & maintenance', 'spend', 'Line 21: Repairs and maintenance'],
  ['Supplies', 'spend', 'Line 22: Supplies'],
  ['Taxes & licenses', 'spend', 'Line 23: Taxes and licenses'],
  ['Travel', 'spend', 'Line 24a: Travel'],
  ['Meals', 'spend', 'Line 24b: Deductible meals (50%)'],
  ['Utilities', 'spend', 'Line 25: Utilities'],
  ['Wages', 'spend', 'Line 26: Wages'],
  ['Software & subscriptions', 'spend', 'Line 27a: Other expenses'],
  ['Bank fees', 'spend', 'Line 27a: Other expenses'],
  ['Phone & internet', 'spend', 'Line 25: Utilities'],
  ['Other expenses', 'spend', 'Line 27a: Other expenses'],
  ['Owner draw', 'transfer', ''],
  ['Loans to others', 'transfer', ''],
  ['Charitable donations', 'transfer', ''],
  ['Property & equipment purchases', 'transfer', ''],
  ['Deposits & escrow', 'transfer', ''],
  ['Loans received', 'transfer', ''],
  ['Transfers', 'transfer', ''],
  ['Credit card payments', 'transfer', ''],
  ['Checks & payments to review', 'spend', ''],
  ['Large items to sort', 'spend', ''],
  ['Uncategorized', 'spend', ''],
];

// Money going out over this much waits in "Large items to sort" (unless you've taught Ledger that payee).
export const LARGE = 5000;
export const LARGE_CAT = 'Large items to sort';

// The keyword engine speaks personal categories; this maps them for business books.
const TO_BUSINESS = {
  Income: 'Sales', Groceries: 'Supplies', Dining: 'Meals', Transport: 'Car & truck', Shopping: 'Supplies',
  Housing: 'Rent or lease', Utilities: 'Utilities', Subscriptions: 'Software & subscriptions', Travel: 'Travel',
  Insurance: 'Insurance', 'Fees & interest': 'Bank fees', Taxes: 'Taxes & licenses', Transfers: 'Transfers',
  Education: 'Other expenses', Cash: 'Owner draw', 'Gifts & donations': 'Charitable donations',
};

// Vendors that only make sense in business books, checked before the household list.
const BUSINESS_KEYWORDS = [
  ['Office expense', /\b(office depot|officemax|office max|staples|ups store|fedex office|fedex kinkos|usps|post office|postage|stamps com|pitney bowes|toner|printer ink)\b/],
  ['Repairs & maintenance', /\b(plumb\w*|hvac|heating|air conditioning|electrician|electrical|repairs?|handyman|maintenance|locksmith|roofing|roofer|pest control|exterminat\w*|janitorial|cleaning service|landscap\w*|lawn care|glass co|garage door)\b/],
  ['Contract labor', /\b(contractor|subcontract\w*|freelanc\w*|upwork|fiverr|toptal|1099)\b/],
  ['Legal & professional', /\b(attorney|law office|law firm|legal|lawyer|cpa|accountant|accounting|bookkeep\w*|tax prep\w*|consulting|notary|esq)\b/],
  ['Advertising', /\b(facebook ads|fb ads|meta ads|meta platforms|google ads|adwords|yelp|nextdoor|advertis\w*|marketing|vistaprint|signs?|banner|promo\w*)\b/],
  ['Wages', /\b(gusto|adp|paychex|payroll|wages|salary)\b/],
  // DoorDash orders are filed as Supplies in business books (the owner's choice), not Meals.
  ['Supplies', /\b(doordash\w*|door dash)\b/],
  ['Supplies', /\b(uline|grainger|fastenal|supply|supplies|sherwin williams|ace hardware|true value|menards|harbor freight)\b/],
  ['Taxes & licenses', /\b(license|licensing|permit|secretary of state|eftps|sales tax|business tax|dept of revenue|department of revenue|franchise tax)\b/],
  ['Rent or lease', /\b(lease|equipment rental|storage unit|public storage|extra space)\b/],
  ['Insurance', /\b(insurance|workers comp|general liability|bond)\b/],
];

// A category name from someone else's report → one of this book's categories, or null.
export function resolveCategory(name, categoryNames) {
  const n = normalize(name);
  if (!n) return null;
  const exact = categoryNames.find(c => normalize(c) === n);
  if (exact) return exact;
  const personal = DEFAULT_CATEGORIES.find(c => normalize(c[0]) === n)?.[0];
  if (personal && TO_BUSINESS[personal] && categoryNames.includes(TO_BUSINESS[personal])) return TO_BUSINESS[personal];
  const ALIAS = { 'office supplies': 'Office expense', office: 'Office expense', 'meals & entertainment': 'Meals', 'meals and entertainment': 'Meals', fuel: 'Car & truck', gas: 'Car & truck',
    auto: 'Car & truck', vehicle: 'Car & truck', mileage: 'Car & truck', software: 'Software & subscriptions', subscriptions: 'Software & subscriptions', 'professional fees': 'Legal & professional',
    legal: 'Legal & professional', accounting: 'Legal & professional', marketing: 'Advertising', ads: 'Advertising', payroll: 'Wages', salaries: 'Wages', rent: 'Rent or lease',
    repairs: 'Repairs & maintenance', maintenance: 'Repairs & maintenance', 'bank charges': 'Bank fees', 'merchant fees': 'Bank fees', phone: 'Phone & internet', internet: 'Phone & internet',
    revenue: 'Sales', income: 'Sales', 'sales income': 'Sales', contractors: 'Contract labor', licenses: 'Taxes & licenses', taxes: 'Taxes & licenses', airfare: 'Travel', lodging: 'Travel', hotel: 'Travel' };
  const a = ALIAS[n] || ALIAS[n.replace(/s$/, '')];
  if (a && categoryNames.includes(a)) return a;
  return categoryNames.find(c => normalize(c).replace(/s$/, '') === n.replace(/s$/, '')) || null;
}

// Paying off a credit card, seen from the bank account.
const CARD_PAYMENT = /\b(amex|american express|capital one|capitalone|citi ?cards?|citicard|discover (card|bank|e ?pay\w*)|barclay\w*|synchrony|card ?services|cardmember|credit ?(card|crd)|crd ?(pmt|autopay|epay)|card ?(pmt|payment)|cc ?(pmt|payment)|chase (card|credit|epay)|apple card|gs bank|bank of america card|wells fargo card)\b/;
// The same payment seen from the card statement.
const CARD_SIDE = /\b(payment|pymt|pmt|autopay|auto pay|thank you|epayment|e payment)\b/;
// Account names that are credit cards.
export const isCardAccount = a => /\b(card|visa|amex|american express|mastercard|master card|discover|credit)\b/i.test(String(a || ''));
// Person-to-person payments. Zelle is a bank transfer; the others are payment apps.
export const ZELLE = /\bzelle\b/;
const WIRE = /\b(wire|wires|wired|fedwire|swift)\b/;
export const PAY_APP = /\b(cash ?app|sq ?cash|square cash|venmo|paypal)\b/;

// Who a Zelle or payment-app line goes to, as a stable key: "ZELLE TO 8325551234 CONF# AB12"
// and "Zelle to 832-555-1234 ref PP9X" → "zelle 8325551234". Null for any other line.
export function paymentKey(desc) {
  const n = normalize(desc);
  const app = ZELLE.test(n) ? 'zelle' : PAY_APP.test(n) ? 'app' : null;
  if (!app) return null;
  const who = n
    .replace(/\b(conf(irmation)?|ref(erence)?|trn|trace|txn|transaction|id|on)( (no|num|number))? [a-z0-9]+/g, ' ') // confirmation codes, dates
    .replace(/\b(\d{3}) (\d{3}) (\d{4})\b/g, '$1$2$3') // a phone written with dashes
    .replace(P2P_WORDS, ' ').split(' ')
    .filter(w => w && !NOISE.has(w) && !['payment', 'pmt', 'zel', 'app', 'cash', 'sq'].includes(w)
      && (/^\d{7,}$/.test(w) || (!/\d/.test(w) && w.length > 1)))
    .slice(0, 4).join(' ');
  return who ? `${app} ${who}` : null;
}

// A check the bank paid: "CHECK 1042", "CHK #1042".
const PROCESSOR = /\b(stripe|shopify|clover|toast inc|etsy|ebay|wix payments|intuit (deposit|payments)|qbms|authnet|authorize net|merchant (dep|deposit|bankcd|services)|bankcard (dep|deposit)|heartland|paymentech|worldpay|amazon payments|amzn payout|helcim|stax|payment depot)\b/;
const BANK_CHECK = /\b(check|chk|ck|cheque)( no| number| num)? 0*\d{1,10}\b/;
// Checks the bank writes for you (cashier's, official, teller, counter, certified) and money orders:
// money out to someone, with the bank's own serial number, not one of your numbered checks.
const BANK_DRAFT = /\b(cashier s|cashiers|cashier|official|teller|counter|certified|treasurer s|treasurers) (check|chk|cheque)s?\b|\bmoney orders?\b/;
// Ordering or printing checks: a bank charge.
const CHECK_SUPPLY = /\b(check|checks|chk) (order|orders|printing|print|charge)\b|\b(deluxe|harland clarke)\b/;
// A check you deposited that bounced, or a returned item: the bank takes the money back.
const RETURNED = /\b(returned (check|chk|item|deposit)|deposited item returned|return(ed)? item|item returned|chargeback|nsf return)\b/;
// The number on these lines is the bank's, not one of the owner's checks.
export const notOwnCheck = desc => { const n = normalize(desc); return BANK_DRAFT.test(n) || CHECK_SUPPLY.test(n) || RETURNED.test(n); };

// Picks the best category that exists in this book. account (optional) is the statement's account name.
export function categorizeFor(desc, amount, categoryNames, account) {
  const n = normalize(desc);
  // A wire in or out of a business is real money to or from someone (a seller, a title company,
  // a lender): never a quiet transfer. Left to sort, so it shows in To review (Large items if big).
  if (categoryNames.includes('Office expense') && WIRE.test(n) && !/\bfees?\b/.test(n)) return 'Uncategorized';
  if (categoryNames.includes('Credit card payments')) {
    const card = account !== undefined && isCardAccount(account);
    if (card ? amount > 0 && CARD_SIDE.test(n) : amount < 0 && CARD_PAYMENT.test(n)) return 'Credit card payments';
    if (account === undefined && CARD_PAYMENT.test(n)) return 'Credit card payments';
  }
  if (amount < 0 && CHECK_SUPPLY.test(n) && categoryNames.includes('Bank fees')) return 'Bank fees';
  if (amount < 0 && !/\b(fee|fees|charge)\b/.test(n)) {
    if (RETURNED.test(n)) return 'Uncategorized'; // undoes a deposit: file it like the deposit it took back
    if (BANK_DRAFT.test(n) && categoryNames.includes('Checks & payments to review')) return 'Checks & payments to review';
  }
  if (amount < 0 && categoryNames.includes('Checks & payments to review') && BANK_CHECK.test(n) && !notOwnCheck(desc)) return 'Checks & payments to review';
  // Payouts from card processors and online stores into a business account are sales.
  // (Square is left out: its sales come in through the Square sync.)
  if (amount > 0 && categoryNames.includes('Sales') && !(account !== undefined && isCardAccount(account)) && PROCESSOR.test(n)) return 'Sales';
  // In a business, Zelle / Cash App / Venmo money going out is usually paying someone (an expense,
  // and maybe a 1099), and money coming in is usually a customer paying.
  if (categoryNames.includes('Office expense') && (ZELLE.test(n) || PAY_APP.test(n)) && !(account !== undefined && isCardAccount(account))) {
    if (amount < 0 && categoryNames.includes('Checks & payments to review')) return 'Checks & payments to review';
    if (amount > 0 && categoryNames.includes('Sales')) return 'Sales';
  }
  if (amount < 0 && categoryNames.includes('Office expense')) {
    const hit = BUSINESS_KEYWORDS.find(([cat, re]) => categoryNames.includes(cat) && re.test(n));
    if (hit) return hit[0];
  }
  const personal = categorize(desc, amount, []);
  // Money in that only says "deposit" or "refund" isn't known to be a sale: a refund offsets what
  // it refunds, and a deposit can be a loan, the owner's money or money held for someone else.
  // Leave it to be sorted (Claude, or the owner) instead of calling it Sales.
  if (personal === 'Income' && categoryNames.includes('Sales')) {
    if (/\b(interest|dividend)\b/.test(n) && categoryNames.includes('Other income')) return 'Other income';
    if (amount > 0 && /\b(client|customer|invoice|sales?)\b/.test(n) && !/\brefund\b/.test(n)) return 'Sales';
    return 'Uncategorized';
  }
  if (categoryNames.includes(personal)) return personal;
  const mapped = TO_BUSINESS[personal];
  if (mapped && categoryNames.includes(mapped)) return mapped;
  if (amount > 0 && categoryNames.includes('Other income') && personal === 'Income') return 'Other income';
  return 'Uncategorized';
}

// Order matters: the first match wins. Utilities sit before Transfers so
// "PG&E ONLINE PAYMENT" is a bill, not a transfer. Patterns run against normalize(desc).
const KEYWORDS = [
  ['Utilities', /\b(electric|pg&e|pge|con ed|coned|edison|water|sewer|trash|waste management|comcast|xfinity|spectrum|verizon|at&t|att|t mobile|tmobile|internet|utility|utilities|power|energy|duke energy|national grid|gas & electric|fiber|mint mobile|google fi)\b/],
  // Fees before Transfers, so "WIRE TRANSFER FEE" is a bank fee.
  ['Fees & interest', /\b(fees?|interest charge|finance charge|overdraft|late charge|annual fee|service charge|nsf)\b/],
  ['Transfers', /\b(transfer|xfer|zelle|venmo|cash app|payment thank you|thank you payment|autopay|auto pay|online payment|credit card payment|card payment|epay|mobile payment|to savings|from savings|to checking|from checking|internal transfer)\b/],
  ['Income', /\b(payroll|direct dep|direct deposit|salary|dir dep|interest paid|interest payment|dividend|refund|reimburse\w*|deposit|irs treas|tax ref)\b/],
  ['Subscriptions', /\b(netflix|spotify|hulu|disney plus|disney|youtube premium|youtube|apple com|icloud|google storage|google one|adobe|dropbox|patreon|nytimes|new york times|wsj|subscription|prime video|amazon prime|audible|openai|anthropic|claude ai|github|microsoft 365|paramount|peacock|max com|hbo|sirius)\b/],
  ['Dining', /\b(starbucks|coffee|cafe|caffe|espresso|restaurant|grill|pizza|pizzeria|burger|tacos?|taqueria|chipotle|mcdonald s?|doordash|uber eats|ubereats|grubhub|postmates|sweetgreen|panera|dunkin|bar|pub|brewing|brewery|kitchen|bistro|sushi|ramen|diner|chick fil a|wendy s|subway|bakery|deli|bagel|tst|toast)\b/],
  ['Transport', /\b(uber|lyft|shell|chevron|exxon|exxonmobil|mobil|bp|gas station|fuel|parking|park mobile|parkmobile|toll|tolls|transit|metro|mta|bart|clipper|amtrak|arco|valero|sunoco|e zpass|ezpass|fastrak|citgo|marathon|speedway|wawa|sheetz|7 eleven|car wash|jiffy lube|autozone|dmv)\b/],
  ['Shopping', /\b(amazon|amzn|target|walmart|best buy|etsy|ebay|apple store|ikea|home depot|lowe s|lowes|nordstrom|macy s|tj maxx|tjmaxx|marshalls|old navy|gap|nike|zara|uniqlo|h&m|wayfair|shein|temu|kohl s|rei|staples|michaels|bed bath)\b/],
  ['Groceries', /\b(whole foods|wholefds|trader joe s?|safeway|kroger|aldi|publix|wegmans|costco|sprouts|grocery|groceries|supermarket|h e b|heb|food lion|albertsons|vons|instacart|meijer|giant eagle|stop & shop|ralphs|harris teeter|winco|food 4 less|smart & final|market basket|fresh market)\b/],
  ['Housing', /\b(rent|mortgage|hoa|property mgmt|property management|apartments?|realty|landlord|homeowners assoc)\b/],
  ['Health', /\b(pharmacy|cvs|walgreens|rite aid|dental|dentist|doctor|clinic|hospital|medical|health|optometr\w*|vision|kaiser|labcorp|quest diagnostics|urgent care|therapy|counseling)\b/],
  ['Travel', /\b(airlines?|delta air|united air|american air|southwest|jetblue|alaska air|spirit air|frontier air|hotel|marriott|hilton|hyatt|ihg|airbnb|vrbo|expedia|booking com|hertz|avis|enterprise rent|budget rent|tsa)\b/],
  ['Entertainment', /\b(cinema|theater|theatre|amc|regal|ticketmaster|stubhub|seatgeek|steam|playstation|xbox|nintendo|concert|museum|bowling|eventbrite)\b/],
  ['Insurance', /\b(insurance|geico|progressive|state farm|allstate|lemonade|liberty mutual|usaa ins|farmers ins)\b/],
  ['Personal care', /\b(salon|barber|spa|sephora|ulta|gym|fitness|planet fitness|equinox|yoga|peloton|massage|nails)\b/],
  ['Kids & pets', /\b(petco|petsmart|chewy|vet|veterinary|veterinarian|daycare|childcare|toys r us)\b/],
  ['Education', /\b(tuition|school|university|college|coursera|udemy|bookstore)\b/],
  ['Gifts & donations', /\b(donations?|donate|charity|charitable|gofundme|red cross|church|parish|ministry|ministries|tithes?|offering|synagogue|mosque|temple|united way|salvation army|habitat for humanity|st jude|unicef|catholic charities|food bank)\b/],
  ['Taxes', /\b(irs|tax payment|franchise tax|state tax|property tax)\b/],
  ['Cash', /\b(atm|cash withdrawal|withdrawal)\b/],
];

// Lowercase, keep letters/digits/&, everything else becomes a single space.
export function normalize(desc) {
  return String(desc || '')
    .toLowerCase()
    .replace(/[^a-z0-9&]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NOISE = new Set([
  'pos', 'debit', 'credit', 'card', 'purchase', 'recurring', 'checkcard', 'check', 'ach', 'sq', 'tst',
  'pp', 'paypal', 'visa', 'mastercard', 'dda', 'web', 'id', 'ppd', 'ccd', 'pmt', 'payment', 'online',
  'withdrawal', 'deposit', 'electronic', 'preauthorized', 'pre', 'auth', 'authorized', 'on', 'the',
  'sp', 'in', 'www', 'com', 'inc', 'llc', 'co',
  // Bank wording on card and transfer lines, not a merchant: "DEBIT POS AP, AUT 082325 DDA PURCHASE AP".
  'aut', 'dda', 'ap', 'purch', 'pur', 'dbcrd', 'ref', 'ccd', 'des', 'indn', 'cb', 'paymt', 'pmts', 'xfer', 'trn', 'conf',
  'deposit', 'deposits', 'withdrawal', 'transfer', 'pymt', 'trans', 'transaction', 'atm', 'wire', 'outgoing', 'incoming', 'w',
]);

// "ZELLE TO JOHN SMITH" and "CASH APP*JOHN SMITH" are both John Smith.
const P2P_WORDS = /\b(zelle|cash ?app|sq ?cash|square cash|venmo|paypal|inst xfer|to|from|sent|for)\b/g;
const payeePart = desc => normalize(desc).replace(P2P_WORDS, ' ').replace(/\s+/g, ' ').trim();

// A readable payee name from a bank line: "JOE ELECTRIC LLC PMT 0412" → "Joe Electric".
export function payeeName(desc) {
  const words = payeePart(desc).split(' ').filter(w => w && !/\d/.test(w) && !NOISE.has(w) && w.length > 1).slice(0, 4);
  return words.length ? words.map(w => w[0].toUpperCase() + w.slice(1)).join(' ') : String(desc).slice(0, 40);
}

// True when a line names someone (a store, a person), not just bank wording like "DEBIT" or "DEPOSIT".
export const namesSomeone = desc => payeePart(desc).split(' ').some(w => w && !/\d/.test(w) && !NOISE.has(w) && w.length > 1);

// A short merchant key ("blue bottle") used for learned rules.
export function merchantKey(desc) {
  const words = payeePart(desc).split(' ').filter(w => w && !/\d/.test(w) && !NOISE.has(w) && w.length > 1);
  const key = words.slice(0, 2).join(' ');
  return key || normalize(desc).slice(0, 40);
}

// rules: [{pattern, category}] — pattern is already normalized.
export function categorize(desc, amount, rules) {
  const n = normalize(desc);
  for (const r of rules) if (r.pattern && n.includes(r.pattern)) return r.category;
  for (const [cat, re] of KEYWORDS) {
    if (cat === 'Income' && amount <= 0) continue;
    if (cat === 'Transfers' && WIRE.test(n)) continue; // a wire goes to (or comes from) someone else
    if (re.test(n)) return cat;
  }
  return amount > 0 ? 'Income' : 'Uncategorized';
}

// The account a statement file belongs to, from its file name. Monthly statements are often
// named "checking 2026-01.csv" or "Chase_Statement_Jan_2026.pdf": drop the dates, months and
// filler words so a whole year of them lands in one account. Last-4 digits are kept.
const MONTHWORDS = 'jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december';
// An account name that is really a file name or a date ("1/2025", "11/2026eStmt"), not a bank account.
const NAME_FILLER = /\b(e?stmts?|e?statements?|exports?|downloads?|transactions?|activity|history|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/gi;
export const unclearAccount = a => a !== 'Bank account' && (/\b\d{1,2}[/-]\d{2,4}\b/.test(a) || !/[a-z]{2,}/i.test(String(a).replace(/(\d)([a-z])/gi, '$1 $2').replace(NAME_FILLER, ' ').replace(/[^a-z]+/gi, ' ')));

export function accountFromFile(base) {
  const raw = String(base).replace(/[_]+/g, ' ').replace(/(\d)([a-z])/gi, '$1 $2').replace(new RegExp(`\\b(${MONTHWORDS})(\\d)`, 'gi'), '$1 $2').replace(/\s+/g, ' ').trim();
  const s = raw
    .replace(/\b\d{4}[-. ]?\d{2}[-. ]?\d{2}\b/g, ' ')            // 2026-01-31, 20260131
    .replace(/\b\d{1,2}[-. /]\d{1,2}[-. /]\d{2,4}\b/g, ' ')       // 01-31-2026, 1.31.26
    .replace(/\b\d{4}[-. /]\d{1,2}\b|\b\d{1,2}[-. /]\d{4}\b/g, ' ') // 2026-01, 01-2026, 11/2026
    .replace(/\b(0?[1-9]|1[0-2])(19|20)\d{2}\b/g, ' ')                // 112026
    .replace(/\b\d{1,2}[-/]\d{1,2}\b/g, ' ')                     // 7-26, 7/26
    .replace(new RegExp(`\\b(${MONTHWORDS})\\b\\.?`, 'gi'), ' ')
    .replace(/\b(19|20)\d{2}\b/g, ' ')                           // years
    .replace(/\b(statements?|stmts?|estatements?|estmts?|exports?|downloads?|transactions?|activity|history|ending|period|through|thru|to|from|of|copy|final|q[1-4])\b/gi, ' ')
    .replace(/\(\d+\)/g, ' ').replace(/\b\d{1,2}\b/g, ' ')
    .replace(/[-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Nothing but dates and filler (e.g. "7-26eStmt"): a plain name to rename in the preview.
  return (/[a-z]/i.test(s) ? s : 'Bank account').slice(0, 60);
}
