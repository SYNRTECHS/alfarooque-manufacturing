'use client';

/* Receipt voucher (سند قبض) and payment voucher (سند صرف) for one row of acc_payments: a native receipt, payment or
   refund, or a settlement of an imported SmartLife document. English and Arabic on one A4 page, in the same header
   identity and visual language as the SmartLife receipt voucher (app/smartlife/receipt/[id]/print) and the invoice
   documents.

   Every value on the sheet comes from one request to the voucher API (lib/paymentVoucher.js loadVoucher), company
   header included, and the PDF is this same page printed by the server (the root carries `.idoc`, which
   lib/pdf/renderPdfServer waits for). So the screen, the print and the PDF cannot show different data. The sheet is
   rendered only when the voucher has loaded: a failed load shows the reason and a retry, never a half-empty voucher.

   props: api = the voucher API of this document and payment; backHref = where Close goes. */

import { useCallback, useEffect, useState } from 'react';

const money = value => Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const METHOD = { cash: ['Cash', 'نقداً'], bank: ['Bank', 'بنك'] };
const DOC_LABEL = {
  'native:invoice': ['Sales invoice', 'فاتورة مبيعات'], 'native:bill': ['Purchase invoice', 'فاتورة مشتريات'],
  'smartlife:invoice': ['Sales invoice', 'فاتورة مبيعات'], 'smartlife:bill': ['Purchase invoice', 'فاتورة مشتريات'],
};

function Field({ en, ar, name, children, ltr }) {
  return (
    <div className="fld">
      <div className="lbl-en">{en}:</div>
      <div className="val" data-f={name} dir={ltr ? 'ltr' : 'auto'}>{children || '—'}</div>
      <div className="lbl-ar">:{ar}</div>
    </div>
  );
}

const STYLE = `
  @page { size: A4 portrait; margin: 14mm; }
  html, body { background: #f1f1ef !important; }
  .pv-wrap { padding: 18px; min-height: 100vh; background: #f1f1ef; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; color: #1a1a18; }
  .pv-state { max-width: 780px; margin: 40px auto; padding: 24px; background: #fff; border: 1px solid #e2e0da; border-radius: 8px; text-align: center; font-size: 14px; }
  .pv-state p { margin: 0 0 6px; }
  .pv-state .ar { direction: rtl; }
  .pv-state button, .pv-state a { display: inline-block; margin: 12px 4px 0; }
  .idoc { width: 780px; max-width: 100%; box-sizing: border-box; margin: 0 auto; background: #fff; padding: 26px 34px 24px;
          border: 1px solid #e2e0da; box-shadow: 0 2px 10px rgba(0,0,0,.06); position: relative; overflow: hidden;
          -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .hdr { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; border-bottom: 3px solid #006B7A; padding-bottom: 12px; }
  .hdr-en, .hdr-ar { font-size: 10.5px; color: #55534c; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }
  .hdr-ar { text-align: right; direction: rtl; }
  .hdr-name { font-size: 14px; font-weight: 700; color: #006B7A; margin-bottom: 2px; }
  .hdr-logo { height: 58px; width: auto; }
  .ttl { text-align: center; margin: 16px 0 4px; }
  .ttl-ar { font-size: 21px; font-weight: 700; color: #1857a4; letter-spacing: 2px; direction: rtl; }
  .ttl-en { font-size: 12.5px; font-weight: 700; color: #1857a4; text-transform: uppercase; letter-spacing: 1.5px;
            border-bottom: 2px solid #1857a4; display: inline-block; padding-bottom: 2px; margin-top: 3px; }
  .what { text-align: center; font-size: 11px; color: #55534c; margin-top: 6px; }
  .what .ar { direction: rtl; }
  .vno { text-align: center; color: #d0021b; font-size: 18px; font-weight: 700; letter-spacing: 1px; margin: 8px 0 12px; }
  .rev { border: 2px solid #b3261e; background: #fdecea; color: #8c1d18; border-radius: 4px; padding: 8px 12px; margin: 0 0 12px; font-size: 12px; }
  .rev b { font-size: 14px; letter-spacing: 1px; }
  .rev .row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 16px; }
  .rev .reason { margin-top: 4px; overflow-wrap: anywhere; }
  .stamp { position: absolute; top: 42%; left: 50%; transform: translate(-50%, -50%) rotate(-24deg); border: 6px solid #b3261e; color: #b3261e;
           font-size: 54px; font-weight: 800; letter-spacing: 6px; padding: 6px 26px; opacity: .16; white-space: nowrap; pointer-events: none; text-align: center; line-height: 1.15; }
  .stamp span { display: block; font-size: 38px; letter-spacing: 0; }
  .boxes { display: flex; justify-content: space-between; gap: 10px; }
  .box { flex: 1; min-width: 0; border: 1px solid #cfcdc6; background: #f7f7f5; border-radius: 4px; padding: 6px 10px; text-align: center; }
  .box small { display: block; font-weight: 600; font-size: 8.5px; color: #6e6c64; text-transform: uppercase; letter-spacing: .3px; }
  .box b { display: block; font-size: 13px; font-weight: 700; margin-top: 2px; overflow-wrap: anywhere; }
  .fields { margin-top: 14px; }
  .fld { display: grid; grid-template-columns: 150px 1fr 150px; align-items: end; gap: 8px; margin-top: 11px; font-size: 12px; }
  .lbl-en { color: #33322e; font-weight: 600; }
  .lbl-ar { direction: rtl; text-align: right; font-weight: 600; }
  .val { border-bottom: 1px dotted #8a8880; min-height: 18px; padding: 0 6px 2px; text-align: center; font-weight: 600; overflow-wrap: anywhere; }
  .sec { margin-top: 20px; font-size: 12px; font-weight: 700; color: #006B7A; display: flex; justify-content: space-between; gap: 12px; }
  .tbl-wrap { overflow-x: auto; margin-top: 6px; }
  .tbl { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  .tbl th { background: #f1f1ef; border: 1px solid #cfcdc6; padding: 5px 6px; font-weight: 600; text-align: center; vertical-align: top; }
  .tbl th span { display: block; direction: rtl; font-weight: 600; color: #55534c; }
  .tbl td { border: 1px solid #cfcdc6; padding: 6px; text-align: center; overflow-wrap: anywhere; }
  .tbl td.num { white-space: nowrap; font-variant-numeric: tabular-nums; }
  .tbl td small { display: block; color: #6e6c64; }
  .note { margin-top: 6px; font-size: 10.5px; color: #55534c; }
  .note .ar { direction: rtl; }
  .sigs { display: flex; justify-content: space-between; margin-top: 44px; font-size: 11.5px; break-inside: avoid; }
  .sig { width: 30%; text-align: center; }
  .sig .line { border-bottom: 1px dotted #8a8880; height: 22px; margin-bottom: 4px; }
  .sig .ar { direction: rtl; font-weight: 600; }
  .foot { margin-top: 18px; text-align: center; font-size: 8.5px; color: #8c8a80; border-top: 1px solid #e2e0da; padding-top: 6px; }
  .bar { max-width: 780px; margin: 0 auto 12px; display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }
  .bar button, .bar a, .pv-state button, .pv-state a { padding: 9px 16px; min-height: 40px; box-sizing: border-box; border-radius: 8px; border: 1px solid #0f877e;
           background: #0f877e; color: #fff; font-size: 13px; cursor: pointer; text-decoration: none; font-family: inherit; }
  .bar .ghost, .pv-state .ghost { background: #fff; color: #0f877e; }
  .bar button:disabled { opacity: .6; cursor: default; }
  .bar button:focus-visible, .bar a:focus-visible, .pv-state button:focus-visible, .pv-state a:focus-visible { outline: 3px solid #1857a4; outline-offset: 2px; }
  @media (max-width: 600px) {
    .pv-wrap { padding: 8px; }
    .idoc { padding: 16px 12px; }
    .hdr { grid-template-columns: 1fr; text-align: center; }
    .hdr-en, .hdr-ar { text-align: center; }
    .hdr-logo { margin: 0 auto; }
    .boxes { flex-wrap: wrap; }
    .box { flex: 1 1 100%; }
    .fld { grid-template-columns: 1fr 1fr; align-items: start; }
    .fld .val { grid-column: 1 / -1; order: 3; text-align: start; }
    .fld .lbl-en { order: 1; }
    .fld .lbl-ar { order: 2; }
    .tbl { min-width: 520px; }
    .stamp { font-size: 30px; padding: 4px 12px; }
    .stamp span { font-size: 22px; }
    .sigs { margin-top: 28px; }
    .bar { justify-content: stretch; }
    .bar button, .bar a { flex: 1 1 auto; text-align: center; }
  }
  @media print {
    .bar { display: none !important; }
    html, body { background: #fff !important; }
    .pv-wrap { padding: 0; background: #fff !important; min-height: 0; }
    .idoc { box-shadow: none; border: none; padding: 0; width: auto; }
    .tbl-wrap { overflow: visible; }
  }
`;

export default function PaymentVoucher({ api, backHref = '/' }) {
  const [state, setState] = useState({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const isPdf = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('pdf') === '1';

  const load = useCallback(() => {
    setState({ status: 'loading' });
    fetch(api, { credentials: 'same-origin', cache: 'no-store' })
      .then(async response => {
        const body = await response.json().catch(() => null);
        if (!response.ok || !body || !body.voucher) {
          const error = new Error((body && body.error) || 'The voucher could not be loaded.');
          error.status = response.status;
          throw error;
        }
        return body;
      })
      .then(body => setState({ status: 'ready', voucher: body.voucher, company: body.company || {} }))
      .catch(error => setState({ status: 'error', error: error.message || 'The voucher could not be loaded.', code: error.status || 0 }));
  }, [api]);
  useEffect(() => { load(); }, [load]);

  async function downloadPdf() {
    setBusy(true);
    try {
      const response = await fetch(`${api}/pdf`, { credentials: 'same-origin' });
      if (!response.ok || !(response.headers.get('content-type') || '').includes('application/pdf')) throw new Error('unavailable');
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement('a');
      a.href = url; a.download = `${state.voucher?.number || 'voucher'}.pdf`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (_) {
      /* The browser's own print dialog can still save this same page as a PDF. */
      window.print();
    } finally { setBusy(false); }
  }

  if (state.status === 'loading') {
    return (
      <div className="pv-wrap"><style>{STYLE}</style>
        <div className="pv-state" role="status" aria-live="polite"><p>Loading the voucher…</p><p className="ar">جارٍ تحميل السند…</p></div>
      </div>
    );
  }
  if (state.status === 'error') {
    const missing = state.code === 404 || state.code === 409;
    return (
      <div className="pv-wrap"><style>{STYLE}</style>
        <div className="pv-state" role="alert">
          <p>{state.error}</p>
          <p className="ar">{state.code === 404 ? 'هذا السند غير موجود لهذا المستند.' : state.code === 409 ? 'لا يوجد سند لهذه الحركة: لم يتحرك أي مبلغ.' : state.code === 403 ? 'لا تملك صلاحية عرض هذا السند.' : 'تعذر تحميل السند.'}</p>
          {!missing && <button type="button" onClick={load}>Retry · إعادة المحاولة</button>}
          <a className="ghost" href={backHref}>Back · رجوع</a>
        </div>
      </div>
    );
  }

  const v = state.voucher;
  const c = state.company;
  const receipt = v.type === 'receipt';
  const method = METHOD[v.method];
  const account = v.account ? [v.account.code, v.account.name].filter(Boolean).join(' · ') : '';
  const lines = v.allocations || [];
  const later = lines.some(line => line.later_settlements && line.open_now !== line.open_after);
  /* A receipt or payment voucher (v25) against accounts prints its account lines instead of documents; a party voucher
     prints what it left on account as an advance. Neither field exists on a per-document voucher. */
  const accountLines = Array.isArray(v.account_lines) ? v.account_lines : [];
  const accountMode = accountLines.length > 0;
  const openText = value => (Number(value) < 0 ? `${money(Math.abs(Number(value)))} (credit · رصيد دائن)` : money(value));

  return (
    <div className="pv-wrap">
      <style>{STYLE}</style>

      {!isPdf && (
        <div className="bar">
          <button type="button" className="ghost" onClick={() => window.print()}>Print · طباعة</button>
          <button type="button" onClick={downloadPdf} disabled={busy}>{busy ? 'Preparing… · جارٍ التحضير…' : 'Download PDF · تنزيل PDF'}</button>
          <a className="ghost" href={backHref}>Close · إغلاق</a>
        </div>
      )}

      <div className="idoc" data-voucher-id={v.id} data-voucher-type={v.type} data-reversed={v.reversed ? 'yes' : 'no'}>
        {v.reversed && <div className="stamp" aria-hidden="true">REVERSED<span>معكوس</span></div>}

        <div className="hdr">
          <div className="hdr-en">
            <div className="hdr-name">{c.name_en}</div>
            <div>{c.address_en}</div>
            <div>Tel: {c.phone} · CR: {c.cr_number}</div>
            <div>VAT: {c.vat_number}</div>
          </div>
          <img className="hdr-logo" src="/logo.png" alt="" />
          <div className="hdr-ar">
            <div className="hdr-name">{c.name_ar}</div>
            <div>{c.address_ar}</div>
            <div>هاتف: <span dir="ltr">{c.phone}</span> · س.ت: <span dir="ltr">{c.cr_number}</span></div>
            <div>الرقم الضريبي: <span dir="ltr">{c.vat_number}</span></div>
          </div>
        </div>

        <div className="ttl">
          <div className="ttl-ar" data-f="title-ar">{v.title.ar}</div>
          <div><span className="ttl-en" data-f="title-en">{v.title.en}</span></div>
        </div>
        <div className="what"><div>{v.description.en}</div><div className="ar">{v.description.ar}</div></div>
        <div className="vno" dir="ltr" data-f="number">{v.number || '—'}</div>

        {v.reversed && (
          <div className="rev" role="note" data-f="reversal">
            <div className="row"><b>REVERSED</b><b dir="rtl">معكوس</b></div>
            <div className="row">
              <span>Reversed on <b dir="ltr" data-f="reversal-date">{v.reversal.date || '—'}</b>{v.reversal.journal_number ? <> · entry <span dir="ltr">{v.reversal.journal_number}</span></> : null}</span>
              <span dir="rtl">عُكس بتاريخ <span dir="ltr">{v.reversal.date || '—'}</span></span>
            </div>
            <div className="reason">Reason · السبب: <span dir="auto" data-f="reversal-reason">{v.reversal.reason || '—'}</span></div>
            <div>This voucher no longer settles anything. · لم يعد هذا السند يسدد أي مبلغ.</div>
          </div>
        )}

        <div className="boxes">
          <div className="box"><small>Amount · المبلغ ({v.currency})</small><b dir="ltr" data-f="amount">{money(v.amount)}</b></div>
          <div className="box"><small>Date · التاريخ</small><b dir="ltr" data-f="date">{v.date || '—'}</b></div>
          <div className="box"><small>Method · طريقة الدفع</small><b data-f="method">{method ? `${method[0]} · ${method[1]}` : '—'}</b></div>
        </div>

        <div className="fields">
          {v.party && <Field en={receipt ? 'Received from' : 'Paid to'} ar={receipt ? 'استلمنا من' : 'صرفنا إلى'} name="party">{v.party.name}</Field>}
          {v.supplier_invoice_number && <Field en="Supplier VAT number" ar="الرقم الضريبي للمورد" name="supplier-vat" ltr>{v.party_vat_number}</Field>}
          {v.supplier_invoice_number && <Field en="Supplier invoice" ar="فاتورة المورد" name="supplier-invoice" ltr>{v.supplier_invoice_number}</Field>}
          <Field en="Amount in words" ar="المبلغ كتابةً" name="words-en" ltr>{v.amount_in_words ? v.amount_in_words.en : ''}</Field>
          <Field en="In Arabic" ar="بالعربية" name="words-ar">{v.amount_in_words ? <span dir="rtl">{v.amount_in_words.ar}</span> : ''}</Field>
          <Field en={receipt ? 'Received in account' : 'Paid from account'} ar={receipt ? 'الحساب المستلم' : 'الحساب الدافع'} name="account">{account}</Field>
          {v.payment_method && !(v.template && v.template.show_payment_method === false) && <Field en="Payment method" ar="طريقة الدفع" name="payment-method">{[v.payment_method.name, v.payment_method.name_ar && v.payment_method.name_ar !== v.payment_method.name ? v.payment_method.name_ar : null].filter(Boolean).join(' · ')}</Field>}
          {v.unallocated != null && <Field en="On account (advance)" ar="تحت الحساب (دفعة مقدمة)" name="unallocated" ltr>{money(v.unallocated)}</Field>}
          <Field en="Reference" ar="المرجع" name="reference">{v.reference}</Field>
          <Field en="Note" ar="ملاحظة" name="note">{v.note}</Field>
          <Field en="Recorded by" ar="سجّله" name="recorded-by">{v.recorded_by && v.recorded_by.name}</Field>
          <Field en="Journal entry" ar="رقم القيد" name="journal" ltr>{v.journal && v.journal.number}</Field>
        </div>

        {accountMode && (
          <>
            <div className="sec"><span>Accounts of this voucher</span><span dir="rtl">حسابات هذا السند</span></div>
            <div className="tbl-wrap">
              <table className="tbl">
                <thead>
                  <tr>
                    <th scope="col">Account<span>الحساب</span></th>
                    <th scope="col">Description<span>الوصف</span></th>
                    <th scope="col">Amount<span>المبلغ</span></th>
                  </tr>
                </thead>
                <tbody>
                  {accountLines.map((line, i) => (
                    <tr key={i} data-account-line={line.code || i}>
                      <td><b dir="ltr">{line.code || '—'}</b><small>{line.name}{line.name_ar ? ` · ${line.name_ar}` : ''}</small></td>
                      <td>{line.description || '—'}</td>
                      <td className="num" dir="ltr">{money(line.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {!accountMode && <div className="sec"><span>Documents settled by this voucher</span><span dir="rtl">المستندات المسددة بهذا السند</span></div>}
        {!accountMode && !lines.length && <div className="note" data-f="no-allocations">No document is named by this voucher. · لا يوجد مستند مرتبط بهذا السند.</div>}
        {!!lines.length && (
          <div className="tbl-wrap">
            <table className="tbl">
              <thead>
                <tr>
                  <th scope="col">Document<span>المستند</span></th>
                  <th scope="col">Date<span>التاريخ</span></th>
                  <th scope="col">Document total<span>إجمالي المستند</span></th>
                  <th scope="col">{v.reversed ? 'Amount of this voucher' : 'Allocated by this voucher'}<span>{v.reversed ? 'مبلغ هذا السند' : 'المخصص من هذا السند'}</span></th>
                  <th scope="col">{v.reversed ? 'Open without this voucher' : 'Remaining open after this voucher'}<span>{v.reversed ? 'المفتوح بدون هذا السند' : 'المتبقي بعد هذا السند'}</span></th>
                </tr>
              </thead>
              <tbody>
                {lines.map(line => {
                  const label = DOC_LABEL[`${line.source}:${line.doc_type}`] || ['Document', 'مستند'];
                  return (
                    <tr key={`${line.source}:${line.id}`} data-alloc={line.number || line.id}>
                      <td><b dir="ltr" data-f="alloc-number">{line.number || line.id}</b><small>{label[0]} · {label[1]}</small></td>
                      <td className="num" dir="ltr">{line.date || '—'}</td>
                      <td className="num" dir="ltr">{money(line.total_amount)}</td>
                      <td className="num" dir="ltr" data-f="alloc-allocated">{money(line.allocated)}{line.effect === 'lowers_credit' && <small>credit · رصيد دائن</small>}</td>
                      <td className="num" dir="ltr" data-f="alloc-open-after">{openText(line.open_after)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {later && !v.reversed && (
          <div className="note" data-f="later">
            <div>Later settlements changed what is open. Open now: {lines.filter(line => line.open_now !== line.open_after).map(line => `${line.number || line.id} ${openText(line.open_now)}`).join(' · ')}</div>
            <div className="ar">غيّرت تسويات لاحقة المبلغ المفتوح. المبلغ المفتوح حالياً مذكور أعلاه.</div>
          </div>
        )}

        <div className="sigs">
          <div className="sig"><div className="line" /><div className="ar">{receipt ? 'الدافع' : 'المستلم'}</div><div>{receipt ? 'Paid by' : 'Received by'}</div></div>
          <div className="sig"><div className="line" /><div className="ar">المحاسب</div><div>Accountant</div></div>
          <div className="sig"><div className="line" /><div className="ar">المعتمد</div><div>Approved by</div></div>
        </div>

        <div className="foot">
          {c.name_en} · CR {c.cr_number} · VAT {c.vat_number}<br />
          Recorded in Alfarooque Accounting{v.recorded_at ? <> on <span dir="ltr">{String(v.recorded_at).slice(0, 10)}</span></> : null} · <span dir="ltr">{v.number}</span>
          {v.template && (v.template.footer_en || v.template.footer_ar) && <><br />{v.template.footer_en}{v.template.footer_en && v.template.footer_ar ? ' · ' : ''}{v.template.footer_ar && <span dir="rtl">{v.template.footer_ar}</span>}</>}
        </div>
      </div>
    </div>
  );
}
