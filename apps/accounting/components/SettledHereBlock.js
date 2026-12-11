/* "Settled in Alfarooque Accounting": the block an imported SmartLife document carries on screen, in print and in the
   PDF once money was recorded against it here. It sits apart from the document's own totals, which stay SmartLife's
   figures. Presentational only: `block` is lib/settledHere.js settledHereBlock(), `failed` says the settlements could
   not be read (the document then says so instead of printing as if nothing had been recorded).

   A document nobody settled here gets no block at all: the caller renders nothing. */

const T = {
  en: {
    title: 'Settled in Alfarooque Accounting', sub: 'Recorded here after the cutover. The paid and balance above are SmartLife\'s own figures and are not changed.',
    number: 'Voucher', date: 'Date', type: 'Type', amount: 'Amount', state: 'State', inForce: 'In force', reversed: 'Reversed',
    balance: 'Balance in SmartLife', settled: 'Settled here (in force)', open: 'Open amount after these settlements', credit: 'Credit after these settlements',
    over: 'Over-settled: SmartLife now shows a smaller balance than what was recorded here. Review this document.',
    failed: 'Settlements recorded in Alfarooque Accounting could not be loaded. The paid and balance above are SmartLife\'s figures only.', retry: 'Retry',
    kinds: { receipt: 'Receipt', payment: 'Payment', credit_payout: 'Credit paid out', credit_receipt: 'Credit received' },
  },
  ar: {
    title: 'المسدد في محاسبة الفاروق', sub: 'مسجل هنا بعد تاريخ التحويل. المدفوع والمتبقي أعلاه هما أرقام سمارت لايف ولم يتغيرا.',
    number: 'السند', date: 'التاريخ', type: 'النوع', amount: 'المبلغ', state: 'الحالة', inForce: 'سارٍ', reversed: 'معكوس',
    balance: 'الرصيد في سمارت لايف', settled: 'المسدد هنا (الساري)', open: 'المبلغ المفتوح بعد هذه التسويات', credit: 'الرصيد الدائن بعد هذه التسويات',
    over: 'تسوية زائدة: يُظهر سمارت لايف الآن رصيداً أقل مما سُجّل هنا. راجع هذا المستند.',
    failed: 'تعذر تحميل التسويات المسجلة في محاسبة الفاروق. المدفوع والمتبقي أعلاه هما أرقام سمارت لايف فقط.', retry: 'إعادة المحاولة',
    kinds: { receipt: 'قبض', payment: 'دفعة', credit_payout: 'صرف رصيد دائن', credit_receipt: 'استلام رصيد دائن' },
  },
};

const money = value => Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cell = { padding: '6px 8px', borderBottom: '1px solid #e5e2dd' };
const head = { ...cell, background: '#f1f1ef', color: '#33322e', fontWeight: 600, textAlign: 'start' };

export default function SettledHereBlock({ block, failed = false, onRetry, lang = 'en' }) {
  const t = T[lang === 'ar' ? 'ar' : 'en'];
  if (failed) {
    return (
      <div data-settled-here="failed" role="alert" style={{ marginTop: 18, border: '1px solid #b3261e', background: '#fdecea', color: '#8c1d18', padding: '8px 12px', fontSize: 11.5, breakInside: 'avoid' }}>
        {t.failed}{' '}
        {onRetry && <button type="button" className="no-print" onClick={onRetry} style={{ marginInlineStart: 6, padding: '4px 10px', border: '1px solid #8c1d18', borderRadius: 6, background: '#fff', color: '#8c1d18', cursor: 'pointer' }}>{t.retry}</button>}
      </div>
    );
  }
  if (!block) return null;
  const open = Number(block.open_amount);
  return (
    <div data-settled-here="yes" style={{ marginTop: 18, border: '1px solid #006B7A', breakInside: 'avoid', fontSize: 11.5 }}>
      <div style={{ background: '#006B7A', color: '#fff', padding: '6px 10px', fontWeight: 700, fontSize: 12.5 }}>{t.title}</div>
      <div style={{ padding: '6px 10px', color: '#55534c' }}>{t.sub}</div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th scope="col" style={head}>{t.number}</th><th scope="col" style={head}>{t.date}</th><th scope="col" style={head}>{t.type}</th>
              <th scope="col" style={{ ...head, textAlign: 'end' }}>{t.amount}</th><th scope="col" style={head}>{t.state}</th>
            </tr>
          </thead>
          <tbody>
            {block.settlements.map(row => (
              <tr key={row.id} data-settlement={row.number} data-state={row.state} style={row.state === 'reversed' ? { color: '#8c8a80' } : undefined}>
                <td style={{ ...cell, fontWeight: 600 }} dir="ltr">{row.number}</td>
                <td style={cell} dir="ltr">{row.date}</td>
                <td style={cell}>{t.kinds[row.kind] || row.kind}</td>
                <td style={{ ...cell, textAlign: 'end', textDecoration: row.state === 'reversed' ? 'line-through' : 'none' }} dir="ltr">{money(row.amount)}</td>
                <td style={{ ...cell, fontWeight: 600, color: row.state === 'reversed' ? '#b3261e' : '#1b6e3c' }}>{row.state === 'reversed' ? t.reversed : t.inForce}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <tbody>
          <tr><td style={{ ...cell, color: '#6b6b63' }}>{t.balance}</td><td style={{ ...cell, textAlign: 'end', fontWeight: 600 }} dir="ltr" data-settled-source-balance>{money(block.smartlife_balance_amount)}</td></tr>
          <tr><td style={{ ...cell, color: '#6b6b63' }}>{t.settled}</td><td style={{ ...cell, textAlign: 'end', fontWeight: 600 }} dir="ltr" data-settled-amount>{money(block.settled_amount)}</td></tr>
          <tr>
            <td style={{ padding: '8px 10px', background: '#eef6f7', fontWeight: 700 }}>{open < 0 ? t.credit : t.open}</td>
            <td style={{ padding: '8px 10px', background: '#eef6f7', fontWeight: 700, textAlign: 'end' }} dir="ltr" data-settled-open={block.open_amount}>{money(Math.abs(open))} {block.currency}</td>
          </tr>
        </tbody>
      </table>
      {block.over_settled && <div role="alert" style={{ padding: '6px 10px', color: '#8c1d18', background: '#fdecea', fontWeight: 600 }}>{t.over}</div>}
    </div>
  );
}
