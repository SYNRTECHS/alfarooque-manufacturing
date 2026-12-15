'use client';

/* New expense (and edit a draft with ?edit=<id>): a full page, not a popup (components/ExpenseEditor.js). */

import ExpenseEditor from '@/components/ExpenseEditor';

export default function NewExpensePage() {
  return <ExpenseEditor />;
}
