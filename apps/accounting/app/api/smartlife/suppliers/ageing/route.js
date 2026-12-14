'use strict';

/* Payables ageing: every open supplier document by days overdue on a date.
   GET ?as_of=&q=              JSON  (View on Suppliers)
   GET ?as_of=&q=&format=xlsx  Excel (Export on Suppliers)
   Handler: lib/ageingRoutes.js. Figures: acc_report_aging (migration v23) over the register (v19). Read-only. */

const { createAgeingRoute } = require('@/lib/ageingRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = createAgeingRoute('supplier');
