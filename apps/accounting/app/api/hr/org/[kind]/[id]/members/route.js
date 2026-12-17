'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* PUT the members of a team (Edit on Organization Structure). Handlers: lib/hrRoutes.js. */
export const PUT = createHrRoutes().teamMembers.PUT;
