'use strict';

/* Income statement and statement of financial position of the books kept in this app, derived from the native trial
   balance (acc_native_trial_balance, migration v18). Pure: takes the trial balance, returns the two statements.

   Figures are in SmartLife's four decimals as carried by the ledger; nothing is rounded here.

   Rules
   - Only accounts' own figures are used (never a heading's rolled-up total), so nothing is counted twice.
   - Income statement, for the period: revenue = credit − debit movement of Revenue accounts; expenses = debit − credit
     movement of Expense accounts; result = revenue − expenses.
   - Financial position, at the last date: assets = closing debit balance of Asset accounts; liabilities and equity =
     closing credit balance of Liability and Equity accounts; result not yet closed to equity = the closing balance of
     every Revenue and Expense account (the result brought forward by the opening balance plus the period's result).
   - An account with figures but no type is in neither statement. It is listed, and the statements are marked
     incomplete, because guessing its type would put it on the wrong side.
   - Check: assets = liabilities + equity + result not yet closed + untyped balances. It holds whenever the trial
     balance balances; `difference` reports what is left. */

const TYPES = ['Asset', 'Liability', 'Equity', 'Revenue', 'Expense'];
const n = v => Number(v) || 0;
const r4 = v => Math.round(v * 10000) / 10000 + 0;   // + 0: a zero result is 0, never -0

function financialStatements(trialBalance) {
  const rows = (trialBalance && trialBalance.rows) || [];
  const own = rows.map(r => ({ row: r, opening: n(r.own_opening), debit: n(r.own_debit), credit: n(r.own_credit), closing: n(r.own_closing) }))
    .filter(x => x.opening !== 0 || x.debit !== 0 || x.credit !== 0);
  const line = (x, amount) => ({ account_id: x.row.account_id, account_code: x.row.account_code, name: x.row.name, name_ar: x.row.name_ar || null, amount: r4(amount) });
  const of = type => own.filter(x => x.row.account_type === type);
  const sum = list => r4(list.reduce((s, l) => s + l.amount, 0));

  const revenue = of('Revenue').map(x => line(x, x.credit - x.debit)).filter(l => l.amount !== 0);
  const expenses = of('Expense').map(x => line(x, x.debit - x.credit)).filter(l => l.amount !== 0);
  const assets = of('Asset').map(x => line(x, x.closing)).filter(l => l.amount !== 0);
  const liabilities = of('Liability').map(x => line(x, -x.closing)).filter(l => l.amount !== 0);
  const equity = of('Equity').map(x => line(x, -x.closing)).filter(l => l.amount !== 0);
  const untyped = own.filter(x => !TYPES.includes(x.row.account_type)).map(x => line(x, x.closing));

  const periodResult = r4(sum(revenue) - sum(expenses));
  const broughtForward = r4(-[...of('Revenue'), ...of('Expense')].reduce((s, x) => s + x.opening, 0));
  const unclosed = r4(broughtForward + periodResult);
  const untypedNet = sum(untyped);
  const difference = r4(sum(assets) + untypedNet - sum(liabilities) - sum(equity) - unclosed);

  return {
    date_from: trialBalance.date_from, date_to: trialBalance.date_to,
    complete: untyped.length === 0,
    trial_balance_balanced: !!trialBalance.balanced,
    income: { revenue, total_revenue: sum(revenue), expenses, total_expenses: sum(expenses), result: periodResult },
    position: {
      assets, total_assets: sum(assets), liabilities, total_liabilities: sum(liabilities), equity, total_equity: sum(equity),
      result_brought_forward: broughtForward, period_result: periodResult, result_not_closed: unclosed,
      total_liabilities_and_equity: r4(sum(liabilities) + sum(equity) + unclosed),
    },
    untyped: { accounts: untyped, net_balance: untypedNet },
    difference,
    accounts_with_figures: own.length,
  };
}

module.exports = { financialStatements };
