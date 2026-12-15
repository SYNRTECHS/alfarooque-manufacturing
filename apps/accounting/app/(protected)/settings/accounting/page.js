'use client';

/* Settings → Accounting setup. Everything needed to stop keeping the books in SmartLife and keep them here from a
   chosen cutover date: chart of accounts, posting accounts, tax codes, fiscal periods, the cutover date with its
   opening balances, and the trial balance that proves them. Administrators only (middleware + every API route).
   Every change is validated, posted and audited by the database (supabase/acc-schema-v18-accounting-setup.sql). */

import { useState } from 'react';
import Link from 'next/link';
import { GlassButton, GlassTabs } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import OverviewTab from '@/components/accounting-setup/OverviewTab';
import DecisionsTab from '@/components/accounting-setup/DecisionsTab';
import ChartTab from '@/components/accounting-setup/ChartTab';
import PostingTab from '@/components/accounting-setup/PostingTab';
import TaxCodesTab from '@/components/accounting-setup/TaxCodesTab';
import PeriodsTab from '@/components/accounting-setup/PeriodsTab';
import OpeningTab from '@/components/accounting-setup/OpeningTab';
import TrialBalanceTab from '@/components/accounting-setup/TrialBalanceTab';
import StatementsTab from '@/components/accounting-setup/StatementsTab';
import MoneyAccountsTab from '@/components/accounting-setup/MoneyAccountsTab';

export default function AccountingSetupPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [tab, setTab] = useState('overview');

  const tabs = [
    { value: 'overview', label: L('Overview', 'نظرة عامة') },
    { value: 'decisions', label: L('Decisions', 'القرارات') },
    { value: 'chart', label: L('Chart of accounts', 'دليل الحسابات') },
    { value: 'posting', label: L('Posting accounts', 'حسابات الترحيل') },
    { value: 'tax', label: L('Tax codes', 'رموز الضريبة') },
    { value: 'money', label: L('Cash & bank', 'النقدية والبنوك') },
    { value: 'periods', label: L('Periods', 'الفترات') },
    { value: 'opening', label: L('Cutover & opening balances', 'الانتقال والأرصدة الافتتاحية') },
    { value: 'trial', label: L('Trial balance', 'ميزان المراجعة') },
    { value: 'statements', label: L('Statements', 'القوائم المالية') },
  ];
  const current = tabs.find(t => t.value === tab) || tabs[0];

  return (
    <div className="space-y-6 max-w-6xl">
      <PageHeader
        title={L('Accounting setup', 'إعداد المحاسبة')}
        description={L('Keep the books in this app from a cutover date: accounts, posting accounts, tax codes, periods, opening balances taken from SmartLife and the trial balance that proves them.',
          'إمساك الدفاتر في هذا التطبيق اعتباراً من تاريخ الانتقال: الحسابات وحسابات الترحيل ورموز الضريبة والفترات والأرصدة الافتتاحية المأخوذة من SmartLife وميزان المراجعة الذي يثبتها.')}
        actions={<Link href="/settings"><GlassButton variant="secondary">{L('Settings', 'الإعدادات')}</GlassButton></Link>}
      />
      <div className="max-w-full overflow-x-auto pb-1">
        <GlassTabs items={tabs} value={tab} onChange={setTab} />
      </div>
      <section role="tabpanel" aria-label={current.label}>
        {tab === 'overview' && <OverviewTab lang={lang} onOpen={setTab} />}
        {tab === 'decisions' && <DecisionsTab lang={lang} onOpen={setTab} />}
        {tab === 'chart' && <ChartTab lang={lang} />}
        {tab === 'posting' && <PostingTab lang={lang} />}
        {tab === 'tax' && <TaxCodesTab lang={lang} />}
        {tab === 'money' && <MoneyAccountsTab lang={lang} />}
        {tab === 'periods' && <PeriodsTab lang={lang} />}
        {tab === 'opening' && <OpeningTab lang={lang} />}
        {tab === 'trial' && <TrialBalanceTab lang={lang} />}
        {tab === 'statements' && <StatementsTab lang={lang} />}
      </section>
    </div>
  );
}
