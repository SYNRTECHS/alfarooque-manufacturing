'use client';

/* A visible marker for non-production copies of Accounting. Set NEXT_PUBLIC_ENVIRONMENT_LABEL (for example on the
   isolated test stack) and every page, the sign-in page included, says which environment it is and that its
   accounts are separate. Production leaves the variable unset and renders nothing. */
import { useLanguage } from '@/lib/i18n';

const LABEL = process.env.NEXT_PUBLIC_ENVIRONMENT_LABEL || '';

export default function EnvironmentBanner() {
  const { lang } = useLanguage();
  if (!LABEL) return null;
  return (
    <div role="status" className="sticky top-0 z-[60] w-full bg-amber-400 px-3 py-1.5 text-center text-xs font-semibold text-slate-950">
      {lang === 'ar'
        ? `${LABEL} — بيئة اختبار منفصلة. حسابات الاختبار فقط؛ حسابات الإنتاج غير موجودة هنا.`
        : `${LABEL} — separate test environment. Test accounts only; production accounts do not exist here.`}
    </div>
  );
}
