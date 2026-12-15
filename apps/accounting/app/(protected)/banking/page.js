'use client';

/* Cash & bank: the ledger balance of every cash box and bank account vouchers use, as of a chosen day, with the note
   on what the cash-flow report counts (components/accounting-setup/MoneyAccountsTab.js, /api/banking/money-accounts).
   Adding and changing an account is offered only with Manage on Account Balances; the server checks it again. The
   legacy page that wrote the old bank-account tables directly was replaced with this one. */

import Link from 'next/link';
import { GlassButton } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import MoneyAccountsTab from '@/components/accounting-setup/MoneyAccountsTab';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';

export default function CashAndBankPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission('account-balances');
  return (
    <div className="space-y-4">
      <PageHeader
        title={L('Cash & bank', 'النقدية والبنوك')}
        description={L('Balances of the cash boxes and bank accounts kept in this application\'s books, from posted vouchers and the opening balances.', 'أرصدة صناديق النقدية والحسابات البنكية في دفاتر هذا التطبيق، من السندات المرحّلة والأرصدة الافتتاحية.')}
        actions={<Link href="/banking/transfers"><GlassButton variant="secondary">{L('Transfers', 'التحويلات')}</GlassButton></Link>}
      />
      <MoneyAccountsTab lang={lang} canManage={!!perm.manage} />
    </div>
  );
}
