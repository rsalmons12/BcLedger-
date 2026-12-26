# Ledger

Your own bookkeeping website. Sign in, drop in bank and credit card statements, and every transaction gets sorted into a bucket (Groceries, Dining, Rent, Subscriptions and so on), with a monthly summary, a spending breakdown and a searchable transaction list.

- **Web app** with accounts: email and password sign-in, each person's books kept separate.
- **PostgreSQL** database, with versioned migrations in `migrations/`.
- **Deploys** to any host that runs Docker. A one-click Render setup is included, with a custom domain.

## Put it online at your own domain (Render)

1. Push this repository to GitHub.
2. On [render.com](https://render.com), choose **New → Blueprint** and pick the repository. `render.yaml` creates the web service and a PostgreSQL database and connects them. (Render charges for the starter web service and database, roughly $7 and $6 a month.)
3. Optional: in the service's **Environment** tab, set `ANTHROPIC_API_KEY` to turn on Claude features.
4. Open the `.onrender.com` address Render gives you and **create your account**. The first person to sign up is the only one allowed to; set `ALLOW_SIGNUP=1` if you want to let others create accounts.
5. **Your domain:** in the service's **Settings → Custom Domains**, add e.g. `books.yourdomain.com`. Render shows a CNAME record; add it at your domain registrar (GoDaddy, Namecheap, Cloudflare…). HTTPS is set up automatically.

Every push to GitHub redeploys the site, and database migrations run on start.

Other hosts (Railway, Fly.io, DigitalOcean, a VPS) work the same way: build the `Dockerfile`, give it a `DATABASE_URL` for a Postgres database, and set `NODE_ENV=production`.

## Run it on your computer

With Docker (includes the database):

```bash
docker compose up
```

Then open http://localhost:3000.

Without Docker, you need Node.js 22+ and PostgreSQL:

```bash
cp .env.example .env
```

Edit `DATABASE_URL` in `.env` to point at your database, then:

```bash
npm install
```

```bash
npm start
```

The files in `samples/` are fake statements to try it with.

## Check register and Square

- **Checks**: key in check number, date, payee, amount (and optionally category and memo). It is filed into a category right away, so reports and budgets include it. When an imported statement shows "CHECK 1042" for the same amount, the check is marked cleared instead of being counted again. If the statement came first, keying the check fills in the payee on that bank line.
- **Square**: in *Business & people*, paste a Square production access token (developer.squareup.com → your app → Credentials → Production). Ledger brings in each day's sales (income), Square's fees (expense), refunds, and payouts to your bank (transfers), then syncs every few hours. Bank deposits from "Square Inc" are filed as transfers so sales aren't counted twice. The token is stored encrypted with a key derived from `LEDGER_SECRET` (or the database URL if that isn't set).

## Businesses, people and access

- **Multiple businesses.** Use the switcher at the top to open a business or start a new one. Each has its own transactions, categories, invoices, receipts and people. Business books use Schedule C categories; personal ones use household budget categories.
- **Give out logins.** In *Business & people*, add someone's email and pick their access. If they have no login yet, Ledger creates one and shows a temporary password once; they choose their own the first time they sign in.

| Access | Can do |
|---|---|
| Owner | Everything, including adding owners and deleting the business |
| Manager | Budgets, categories, business details, adding people |
| Bookkeeper | Import statements, file transactions, invoices, receipts |
| View only | See everything and download reports |

- **Site admin** (the first account) sees every login, can reset passwords and remove logins.

## Invoices, reports, budgets, receipts

- **Invoices**: numbered automatically, with a private link your customer can open and print. When a bank deposit matches an open invoice, Ledger suggests marking it paid.
- **Reports**: profit & loss by month, quarter or year, and a Schedule C summary for the tax year. Both download as Excel or CSV.
- **Budgets**: a monthly amount per category; the overview flags anything over.
- **Receipts & checks**: drop photos or PDFs. With Claude connected, Ledger reads the vendor, date and total (or check number, payee and amount) and finds the matching bank transaction. Cash receipts can become expenses in one click. Any other file (Excel, CSV, Word, contracts) can be stored too, and spreadsheets can be looked at without downloading them.

## Year-end

The **Year-end** tab shows every year moving through **In progress → Almost finished → Completed → Closed**, with a progress bar. The tab label itself shows where the latest year stands (for example "2025 almost finished 96%").

- **In progress**: transactions still to sort, or write-off questions still open.
- **Almost finished**: only a few items left (or everything so far is done and the year isn't over yet).
- **Completed**: the year is over, every transaction is sorted, every write-off question is decided, every check has a payee, every account has every month, and every 1099 payee has a W-9. **Download the package** is ready.
- **Closed**: locked, see below.

**Have Claude finish the year** (when `ANTHROPIC_API_KEY` is set) sorts everything left in the year, including large items and Zelle/app payments still in their buckets, and decides every open write-off question the way a careful preparer would: income tax and fines aren't deductible, equipment is expensed (Section 179), personal-looking spending isn't unless it plainly served the business, mixed use gets a share. Each decision is saved with its reason and shows as "Claude decided: …". You can change any decision yourself (Write-off, 50%, Not a write-off, or undo), on the Year-end tab or by clicking a label on the Overview. Bank checks that show only a number still need you to key in who they were written to, since nobody else can know.

**Download the package** gives you one ZIP file:

- **Read me first.txt**: income, deductions and net profit, what's in the package, each account and any missing months, what's still open, and the write-off decisions (how many by Claude, how many by you, how much counted as deductible).
- **The books workbook** (described below).
- **Receipts/**, one folder per month, each file named by date, payee and amount.
- **Statements/**, the bank and card statement files you uploaded, by account. Ledger keeps a copy of each statement you import.
- **W-9s/**, for payees on the 1099 list. Use **attach W-9** on the 1099 list (Reports tab) to add them. W-9s aren't sent to Claude.
- **1099s.csv**: every payee over the threshold with form, box and amount, ready for 1099 software.

**Closing a year** (owner or manager) locks it. Nothing dated in that year or before can be added, taken out, recategorized or have its write-off decision changed, so the books keep matching what was filed; notes and check clearing still work, and statements uploaded later skip lines from the closed year. **Reopen** undoes it.

Ledger doesn't file the return or the 1099s itself: the package is what you or whoever files uses to do that.

**Excel only** downloads just the workbook. The workbook has a summary, profit & loss by month, Schedule C totals, every transaction (with its tax line and receipt), uncategorized items, the check register, invoices and what was owed at December 31, the 1099 list and the receipt files. You can also add your CPA under Business & people with **Viewer** access.

The checklist flags what's left to do: transactions without a category, months with no statement, bank checks with no payee, uncashed checks, payees who need a 1099 or a W-9, and expenses of $75 or more without a receipt.

**1099s**: Ledger lists everyone you paid by check, Zelle, Cash App, Venmo or PayPal, plus anyone in Contract labor, Legal & professional, Repairs & maintenance (1099-NEC) or Rent or lease (1099-MISC) however they were paid. Payroll, taxes, utilities, insurance, travel, meals, software and card payments are left out. Card payments don't count toward the total because the card company reports them (1099-K); app payments do count, but are tagged so your CPA can check whether the app already reported them. The threshold is $600 for payments made through 2025 and $2,000 from 2026 on. Mark payees as "Not needed (corporation)" or "Count all their payments", and tick when the W-9 is in. Ledger doesn't file 1099s or tax returns; your accountant or tax software does that.

**Write-offs**: in a business's books every expense gets an answer next to its category: **Write-off**, **50% write-off** (meals), **Not a write-off** (fines, owner draws, donations), **Sort first**, or, when it isn't clear, **Needs a decision** (income tax payments, loan payments, equipment over $2,500) or **Could be personal** (groceries, personal care and the like). Claude decides those (see Year-end), or you do; a decision shows as Write-off, 50%, a percentage, or Not a write-off, with who decided and why. The Reports tab totals them for the year, and the transaction downloads and package have Write-off? and Why columns.

## When the totals look wrong

Each PDF statement is checked against itself: its beginning balance plus the lines read must equal its ending balance. The upload preview and the Statements list show "✓ Matches the statement" or "Off by $…".

When something looks off, the Overview shows **These totals may be off**, and **Fix my books**:
- reads the PDF statements Ledger kept again with today's reader (keeping categories, payees and notes on lines that are still there),
- splits checks printed side by side on one line into one check each,
- removes balance-table lines and lines imported into two accounts (keeping the copy from a statement that adds up),
- can be undone.

Accounts named after a file ("11/2026eStmt") can be moved into the real account; lines already there aren't doubled, and dropping the same statement in again adds nothing.

## A whole year at once

Drop all of a year's statements in at once (up to 100 files). Ledger reads them a few at a time and shows a grid of accounts by month before you import, flagging any month an account has no transactions for. Dates and words like "Statement" or "Jan" are taken out of file names, so "checking 2026-01.csv" through "checking 2026-12.csv" all go to one account named "checking"; type over a name in the grid to rename it for all its files. After the import, the Overview's **Month by month** table shows money in, out, net and what's left to sort for each month, with a column per account that says "missing" for any gap. Click a month to open it. **Excel** downloads have one sheet per month after the full list.

## Spreadsheets in and out

- **Any report gets sorted**: drop an expense report, sales report, payroll summary or QuickBooks export on the Overview tab, as CSV or Excel. Ledger finds the date, description and amount columns, even under headings like "When" or "Total". If the report has its own Category column, each line goes into the matching bucket. If Ledger picks the wrong column, open "Columns" in the preview and choose the right ones.
- **Checks**: "Upload checks from a spreadsheet" on the Checks tab reads check #, date, pay to, amount, memo and category. Checks the bank already paid are matched to the statement line. Checks already in the register are skipped.
- **Customers and past invoices**: two buttons on the Invoices tab. Rows with the same invoice number become one invoice with several lines. A Paid, Balance or Status column records what was paid. Qty × Rate works when there is no Amount column.
- **Downloads**: transactions, the check register, invoices, profit & loss and the tax summary all download as Excel (with money and date formats) or CSV.

Old Excel files (.xls) can't be read: open them in Excel and save as .xlsx or CSV.

## What it reads

| Format | Notes |
|---|---|
| CSV / TSV / Excel (.xlsx) | Columns are detected automatically: date, description, and either one amount column or separate debit/credit columns. Extra lines at the top are skipped. |
| OFX, QFX, QBO | The "Quicken" / "QuickBooks" download most banks offer. Most reliable format. |
| PDF | With Claude on, Claude reads the statement itself. Without it, Ledger reads the PDF text, which works when each transaction is on its own line. Money in or out comes from the statement's sections ("Deposits and Other Credits", "Withdrawals and Other Debits") or, outside them, the wording (DEPOSIT, REF and CREDIT are money in). |

You see a preview of each file before anything is saved. Card statements often show purchases as positive numbers; Ledger guesses when to flip the signs and you can change it per file. Importing the same statement twice, or overlapping statements, is safe: duplicates are skipped.

## How sorting works

You shouldn't have to sort every line. On each upload Ledger files what it can and puts only the rest in **To review** at the top of the Overview.

1. **Your choices are suggested, never forced.** Change a transaction's category and only that one changes. Ledger remembers the merchant or person and fills in the same category on their other lines, now and on future uploads, under **Suggested from your choices** in To review; nothing moves until you click Save (or Save all). Lines with only bank wording ("DEBIT", "DEPOSIT") teach nothing. Rules you type in the Rules panel, contractors' kinds of work and the Square rule still file by themselves. History can undo everything from the last 1, 3, 5 or 15 minutes, hour or day.
2. **Checks, Zelle and payment apps** (business books): a check the bank paid, or money sent by Zelle, Cash App, Venmo or PayPal, goes to **Checks & payments to review**. It counts as an expense and is on the 1099/W-9 list. Type who a check was made out to and it goes into the check register; a check for the same amount as an earlier one (rent, say) suggests that payee. Money coming in by Zelle or an app is filed as Sales.
3. **Large items** (money going out over $5,000) go to **Large items to sort**, counted as expenses until sorted, with Ledger's guess one click away ("Yes, Supplies"). Card payments, transfers, checks and Zelle keep their own buckets, and a payee you've already taught Ledger files itself even when it's large. Tell your CPA about equipment, vehicles and property: those are usually depreciated.
4. **Credit card payments** get their own bucket. They aren't expenses (the purchases on the card statement are), so nothing is counted twice. A payment that shows on both the bank and the card statement is matched and needs no review; one with no card statement is flagged so you know to upload it.
5. **Built-in keywords** cover common merchants and payees (Staples, Home Depot, Shell, ADP, PG&E and a few hundred more). Payouts from Stripe, Shopify, Clover and other card processors into a business account are filed as Sales.
6. **Claude** (when `ANTHROPIC_API_KEY` is set): sorts whatever is still left during the upload and saves each answer as a rule. Its picks show in To review with a "Looks right" button.

Categories you set by hand are never changed. **Transfers** and **Credit card payments** don't count as spending or income.

## Settings

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | none (required) | PostgreSQL connection string. |
| `NODE_ENV` | | Set `production` online: secure cookies, listens on all interfaces. |
| `ALLOW_SIGNUP` | off | Only the first account may sign up. `1` lets anyone with the link create an account. |
| `ANTHROPIC_API_KEY` | | Turns on Claude for PDF reading and sorting. Or run `ant auth login` on your own machine. |
| `CLAUDE_MODEL` | `claude-opus-5-5` | e.g. `claude-haiku-5-5` to keep costs very low. |
| `LEDGER_DISABLE_AI` | | `1` turns Claude off even when a key is set. |
| `PORT` | `3000` | |

**What goes to Claude** (only when it's on): PDF statements you import, and the descriptions and amounts of uncategorized transactions when you click "Sort with Claude".

## Security

- Passwords are hashed with scrypt; sessions are random tokens stored only as hashes, in httpOnly cookies (Secure in production).
- Every query is scoped to the signed-in user; the tests check that one account can't read or change another's data.
- State-changing requests need a custom header (blocks cross-site request forgery); sign-in is rate limited; strict Content-Security-Policy.
- Forgot your password? With access to the server: `npm run reset-password -- you@example.com` prints a new one.

## Development

```bash
npm run dev
```

```bash
npm test
```

Tests need `TEST_DATABASE_URL` (a throwaway database; the tests wipe it). GitHub Actions runs them on every push.

- `server.js`: Express API and pages
- `lib/auth.js`: accounts, sessions, CSRF, rate limits
- `lib/db.js` + `migrations/`: PostgreSQL connection and schema
- `lib/parse.js`: CSV, OFX and PDF readers
- `lib/categorize.js`: categories and keyword rules
- `lib/ai.js`: Claude calls
- `public/`: the web pages (plain HTML, CSS and JS, no build step)
