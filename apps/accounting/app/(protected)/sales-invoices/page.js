'use client';

import { useState } from 'react';
import Link from 'next/link';
import { GlassButton, toast } from '@/components/glass';
import DocumentRegisterList from '@/components/DocumentRegisterList';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { documentRequest } from '@/lib/documentActions';

const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };




export default function InvoicesPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [busyId, setBusyId] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [caps, setCaps] = useState(null);
  const perm = useModulePermission('sales-invoices');
  const refresh = () => setReloadToken(n => n + 1);


  async function act(doc, body, okMessage) {
    setBusyId(doc.id);
    try { const result = await documentRequest(`/api/invoices/${doc.id}`, 'PATCH', { ...body, expected_version: doc.version }); toast(okMessage, 'success');
      if (result.zatca && !['accepted','accepted_with_warnings'].includes(result.zatca.status)) {
        toast(L('Check ZATCA status. Do not post again.', 'تحقق من حالة الفاتورة ولا تكرر الترحيل.'), 'error');
      }
    }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }
  const issueDoc = doc => { if (confirm('Post this invoice? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.')) act(doc, { action: 'post' }, 'Invoice posted'); };
  const cancelDoc = doc => { const reason = prompt('Reason for the credit note reversing this posted invoice:'); if (reason && reason.trim()) act(doc, { action: 'reverse', reason }, 'Invoice reversed'); };

  async function del(doc) {
    if (!confirm('Delete this draft invoice?')) return;
    setBusyId(doc.id);
    try { const result = await documentRequest(`/api/invoices/${doc.id}`, 'DELETE'); toast(L('Draft deleted.', 'تم حذف المسودة.'), 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Sales Invoices', 'فواتير المبيعات')}</h1>
        {perm.add && <Link href="/sales-invoices/new"><GlassButton>{L('+ New sales invoice', '+ فاتورة مبيعات جديدة')}</GlassButton></Link>}
      </div>
      {caps && !caps.invoicePosting && <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Drafts only. Fiscal issuance is off. Imported invoices are historical copies.', 'الإصدار الضريبي متوقف. الفواتير الجديدة مسودات فقط، والمستوردة نسخ تاريخية.')}</div>}

      <DocumentRegisterList canExport={!!perm.export} canCorrect={!!perm.edit} kind="sale" reloadToken={reloadToken} onCapabilities={setCaps} renderNativeActions={doc => (
        <>
          {doc.status === 'Draft' && perm.edit && <Link href={`/sales-invoices/new?edit=${doc.id}`}><GlassButton variant="secondary" size="sm" disabled={busyId === doc.id}>{L('Edit', 'تعديل')}</GlassButton></Link>}
          {doc.status === 'Draft' && perm.post && caps?.invoicePosting && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => issueDoc(doc)}>{L('Post', 'ترحيل')}</GlassButton>}
          {doc.status === 'Draft' && perm.delete && <GlassButton variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => del(doc)}>{L('Delete', 'حذف')}</GlassButton>}
          {doc.status === 'Posted' && perm.reverse && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => cancelDoc(doc)}>{L('Credit note', 'إشعار دائن')}</GlassButton>}
        </>
      )} />
    </div>
  );
}
