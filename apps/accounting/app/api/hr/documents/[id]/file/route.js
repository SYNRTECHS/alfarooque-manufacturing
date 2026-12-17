'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* The file of an HR document: GET download (View), POST multipart upload (Edit). Identity documents need ID access. */
const routes = createHrRoutes().documentFile;
export const GET = routes.GET;
export const POST = routes.POST;
