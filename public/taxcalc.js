// A rough federal (and optional state) tax estimate from a business's net profit.
// Sole owner or partner: income tax on the profit plus self-employment tax (Social Security
// and Medicare). Not tax advice: a starting point for setting money aside.
// No DOM here, so it can be tested on its own.

// Federal figures by tax year (IRS Rev. Proc. 2023-34, 2024-40, 2025-32; SSA wage base).
// brackets: the top of each rate band, from 10% up; 37% above the last.
const RATES = [0.10, 0.12, 0.22, 0.24, 0.32, 0.35, 0.37];
const YEARS = {
  2024: {
    std: { single: 14600, married: 29200, head: 21900 },
    brackets: {
      single: [11600, 47150, 100525, 191950, 243725, 609350],
      married: [23200, 94300, 201050, 383900, 487450, 731200],
      head: [16550, 63100, 100500, 191950, 243700, 609350],
    },
    ssBase: 168600, qbi: { single: 191950, married: 383900, head: 191950 }, qbiRange: { single: 50000, married: 100000, head: 50000 },
  },
  2025: {
    std: { single: 15750, married: 31500, head: 23625 },
    brackets: {
      single: [11925, 48475, 103350, 197300, 250525, 626350],
      married: [23850, 96950, 206700, 394600, 501050, 751600],
      head: [17000, 64850, 103350, 197300, 250500, 626350],
    },
    ssBase: 176100, qbi: { single: 197300, married: 394600, head: 197300 }, qbiRange: { single: 50000, married: 100000, head: 50000 },
  },
  2026: {
    std: { single: 16100, married: 32200, head: 24150 },
    brackets: {
      single: [12400, 50400, 105700, 201775, 256225, 640600],
      married: [24800, 100800, 211400, 403550, 512450, 768700],
      head: [17700, 67450, 105700, 201750, 256200, 640600],
    },
    ssBase: 184500, qbi: { single: 201750, married: 403500, head: 201750 }, qbiRange: { single: 75000, married: 150000, head: 75000 },
  },
};
const KNOWN = Object.keys(YEARS).map(Number);
export const STATUSES = { single: 'Single', married: 'Married filing jointly', head: 'Head of household' };

// Tax on taxable income from the bracket table.
export function incomeTax(taxable, bands) {
  let tax = 0, low = 0;
  for (let i = 0; i < RATES.length; i++) {
    const high = i < bands.length ? bands[i] : Infinity;
    if (taxable > low) tax += (Math.min(taxable, high) - low) * RATES[i];
    low = high;
  }
  return tax;
}

const r2 = n => Math.round(n * 100) / 100;

// profit: the business's net profit for the year. share: your share of it (1 = all of it).
// other: other income on the same return (W-2 wages and so on). wages: the W-2 part of it.
// paid: estimated payments and withholding already made. stateRate: state income tax, as a fraction.
export function estimate({ year, profit, share = 1, status = 'single', other = 0, wages = 0, paid = 0, stateRate = 0 }) {
  const y = Number(year);
  const used = KNOWN.includes(y) ? y : y > Math.max(...KNOWN) ? Math.max(...KNOWN) : Math.min(...KNOWN);
  const T = YEARS[used];
  const st = STATUSES[status] ? status : 'single';
  const mine = Math.max(0, Number(profit) || 0) * Math.min(1, Math.max(0, Number(share) || 0));

  // Self-employment tax: 92.35% of the profit, Social Security up to the wage base (less W-2 wages), Medicare on all.
  const se = mine * 0.9235;
  let seTax = 0;
  if (se >= 400) {
    const ssRoom = Math.max(0, T.ssBase - Math.max(0, wages));
    seTax = Math.min(se, ssRoom) * 0.124 + se * 0.029;
  }
  // Additional Medicare tax (0.9%) on wages and self-employment earnings over the threshold.
  const addlLimit = st === 'married' ? 250000 : 200000;
  const addlMedicare = se >= 400 ? Math.max(0, Math.max(0, wages) + se - Math.max(addlLimit, Math.max(0, wages))) * 0.009 : 0;
  const halfSE = seTax / 2;

  const agi = Math.max(0, mine + Math.max(0, other) - halfSE);
  const beforeQBI = Math.max(0, agi - T.std[st]);
  // Qualified business income deduction: 20%, phased out above the income limit (assumed to be
  // a service business with no W-2 payroll, the cautious case: the estimate errs on the high side).
  const qbiFull = 0.2 * Math.max(0, mine - halfSE);
  const over = Math.max(0, beforeQBI - T.qbi[st]);
  const qbi = Math.min(qbiFull * Math.max(0, 1 - over / T.qbiRange[st]), 0.2 * beforeQBI);
  const taxable = Math.max(0, beforeQBI - qbi);

  const federal = incomeTax(taxable, T.brackets[st]);
  // Only the income tax on this business: the tax with it, less the tax without it.
  const withoutAgi = Math.max(0, Math.max(0, other) - T.std[st]);
  const federalOnBusiness = Math.max(0, federal - incomeTax(withoutAgi, T.brackets[st]));
  const state = Math.max(0, mine - halfSE) * Math.max(0, Number(stateRate) || 0);
  const total = federalOnBusiness + seTax + addlMedicare + state;
  const marginal = RATES[T.brackets[st].findIndex(b => taxable <= b)] ?? 0.37;

  return {
    year: y, ratesYear: used, status: st, profit: r2(Number(profit) || 0), yourProfit: r2(mine),
    seTax: r2(seTax + addlMedicare), halfSE: r2(halfSE), qbi: r2(qbi), standard: T.std[st], taxable: r2(taxable),
    federal: r2(federalOnBusiness), state: r2(state), total: r2(total), paid: r2(Math.max(0, paid)),
    owed: r2(Math.max(0, total - Math.max(0, paid))), quarterly: r2(total / 4),
    effective: mine > 0 ? total / mine : 0, marginal,
  };
}

// Federal estimated-tax due dates for a tax year.
export const dueDates = year => [`April 15, ${year}`, `June 15, ${year}`, `September 15, ${year}`, `January 15, ${Number(year) + 1}`];
