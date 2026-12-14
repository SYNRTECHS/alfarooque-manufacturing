'use client';

import { useState } from 'react';
import Link from 'next/link';
import { GlassButton, toast } from '@/components/glass';
import DocumentRegisterList from '@/components/DocumentRegisterList';
import SmartLifeSyncBar from '@/components/SmartLifeSyncBar';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { documentRequest } from '@/lib/documentActions';

const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };


export default function BillsPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [busyId, setBusyId] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [caps, setCaps] = useState(null);
  const perm = useModulePermission('purchases');
  const refresh = () => setReloadToken(n => n + 1);


  async function act(doc, body, okMessage) {
    setBusyId(doc.id);
    try { await documentRequest(`/api/bills/${doc.id}`, 'PATCH', { ...body, expected_version: doc.version }); toast(okMessage, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }
  const issueDoc = doc => { if (confirm('Post this bill? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.')) act(doc, { action: 'post' }, 'Bill posted'); };
  const cancelDoc = doc => { const reason = prompt('Reason for reversing this posted bill:'); if (reason && reason.trim()) act(doc, { action: 'reverse', reason }, 'Bill reversed'); };

  async function del(doc) {
    if (!confirm('Delete this draft bill?')) return;
    setBusyId(doc.id);
    try { await documentRequest(`/api/bills/${doc.id}`, 'DELETE'); toast(L('Draft deleted.', 'تم حذف المسودة.'), 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Purchase Invoices', 'فواتير المشتريات')}</h1>
        {perm.add && <Link href="/purchase-invoices/new"><GlassButton>{L('+ New purchase invoice', '+ فاتورة مشتريات جديدة')}</GlassButton></Link>}
      </div>
      {caps && !caps.billPosting && <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Posting new Alfarooque purchase invoices is switched off: drafts only.', 'ترحيل فواتير المشتريات الجديدة متوقف: مسودات فقط.')}</div>}

      <SmartLifeSyncBar moduleKey="purchases" onSynced={refresh} />
      <DocumentRegisterList canExport={!!perm.export} canCorrect={!!perm.edit} kind="purchase" reloadToken={reloadToken} onCapabilities={setCaps} renderNativeActions={doc => (
        <>
          {doc.status === 'Draft' && perm.edit && <Link href={`/purchase-invoices/new?edit=${doc.id}`}><GlassButton variant="secondary" size="sm" disabled={busyId === doc.id}>{L('Edit', 'تعديل')}</GlassButton></Link>}
          {doc.status === 'Draft' && perm.post && caps?.billPosting && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => issueDoc(doc)}>{L('Post', 'ترحيل')}</GlassButton>}
          {doc.status === 'Draft' && perm.delete && <GlassButton variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => del(doc)}>{L('Delete', 'حذف')}</GlassButton>}
          {doc.status === 'Posted' && perm.reverse && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => cancelDoc(doc)}>{L('Reverse', 'عكس')}</GlassButton>}
        </>
      )} />
    </div>
  );
}
