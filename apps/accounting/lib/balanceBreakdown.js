'use strict';

/* One definition of receivables / payables for every screen.
   gross   = sum of positive open balances (what customers still owe, or what we still owe suppliers);
   credits = sum of negative balances (returns and overpayments not yet refunded or applied), shown as a negative;
   net     = gross + credits.
   The dashboard used to show net and the Reports hub gross, both labelled "Receivables". Each document is rounded to
   halalas first, as printed. */
const r2 = n => Math.round(n * 100) / 100;

function balanceBreakdown(rows, key = 'balance_amount') {
  let gross = 0; let credits = 0; let openCount = 0; let creditCount = 0;
  for (const row of rows || []) {
    const v = r2(Number(row?.[key]) || 0);
    if (v > 0) { gross += v; openCount++; } else if (v < 0) { credits += v; creditCount++; }
  }
  return { gross: r2(gross), credits: r2(credits), net: r2(gross + credits), openCount, creditCount };
}

module.exports = { balanceBreakdown };
