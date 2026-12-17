'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* PATCH one organization unit (Edit); ?action=activate|deactivate (Delete). Units are never deleted. */
export const PATCH = createHrRoutes().orgUnit.PATCH;
