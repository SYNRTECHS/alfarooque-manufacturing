'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Organization units of one kind (branch, department, section, job_title, work_location, team): GET (View), POST (Add). */
const routes = createHrRoutes().org;
export const GET = routes.GET;
export const POST = routes.POST;
