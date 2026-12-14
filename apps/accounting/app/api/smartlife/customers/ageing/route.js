'use strict';

/* Receivables ageing: every open customer document by days overdue on a date.
   GET ?as_of=&q=              JSON  (View on Customers)
   GET ?as_of=&q=&format=xlsx  Excel (Export on Customers)
   Handler: lib/ageingRoutes.js. Figures: acc_report_aging (migration v23) over the register (v19). Read-only. */

const { createAgeingRoute } = require('@/lib/ageingRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = createAgeingRoute('customer');
