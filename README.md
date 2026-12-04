# Ledger

Your own little QuickBooks. Drop in bank and credit card statements and every transaction gets sorted into a bucket (Groceries, Dining, Rent, Subscriptions and so on), with a monthly summary, a spending breakdown and a searchable transaction list.

Everything stays on your computer in one SQLite file (`data/ledger.db`).

## Run it

You need Node.js 20 or newer.

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:3000.

To try it out, drop the files in `samples/` (fake data) onto the page.

## What it reads

| Format | Notes |
|---|---|
| CSV / TSV | Columns are detected automatically: date, description, and either one amount column or separate debit/credit columns. Extra lines at the top of the file are skipped. |
| OFX, QFX, QBO | The "Quicken" / "QuickBooks" download most banks offer. Most reliable format. |
| PDF | With Claude connected (below), Claude reads the statement itself. Without it, Ledger reads the PDF text, which works when the statement lists one transaction per line. |

Before anything is saved you see a preview of each file. Card statements often show purchases as positive numbers; Ledger guesses when to flip the signs, and you can change it per file.

Importing the same statement twice, or statements that overlap, is safe: duplicates are skipped.

## How sorting works

1. **Your rules** win first. When you change a transaction's category, Ledger offers to make a rule ("always file *blue bottle* as Dining") and re-files everything that matches. You can also add rules by hand.
2. **Built-in keywords** cover common merchants (Trader Joe's, Uber, Netflix, PG&E, payroll, card payments, and a few hundred more).
3. **Claude** (optional): the "Sort with Claude" button sends the descriptions still in *Uncategorized* to Claude, and each answer is saved as a rule so next month's statement files itself.

Anything you set by hand is never changed by rules.

**Transfers** (moves between your own accounts and credit card payments) are not counted as spending or income, so paying off your card isn't counted twice.

## Connect Claude (optional)

Sign in with your Anthropic Console account:

```bash
ant auth login
```

Or set an API key before starting:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

Restart `npm start`; it prints `Claude features: on`. By default it uses `claude-opus-5-5`; set `CLAUDE_MODEL` to use another model (for example `claude-haiku-5-5` to keep costs very low). Set `LEDGER_DISABLE_AI=1` to turn it off.

What gets sent: PDF statements you import (only when Claude is on), and the descriptions and amounts of uncategorized transactions when you click "Sort with Claude". Nothing else leaves your machine.

## Settings

| Variable | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | Only your computer can open it. Set `0.0.0.0` to reach it from your phone on the same Wi-Fi. There is no login, so don't expose it to the internet. |
| `LEDGER_DB` | `data/ledger.db` | Back this file up. |

## Development

```bash
npm run dev
```

```bash
npm test
```

- `server.js`: Express API
- `lib/parse.js`: CSV, OFX and PDF readers
- `lib/categorize.js`: categories and keyword rules
- `lib/ai.js`: Claude calls (PDF reading, sorting)
- `public/`: the web page (plain HTML, CSS and JS, no build step)
