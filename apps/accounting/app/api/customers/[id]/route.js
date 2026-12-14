'use strict';

/* One customer of the editable master.
   GET                                    read         (View on Customers)
   PATCH  { ...fields, updated_at }       update       (Edit on Customers); a stale updated_at answers 409
   PATCH  ?action=reactivate              reactivate   (Delete on Customers)
   DELETE ?updated_at=                    deactivate   (Delete on Customers); the row is kept, never deleted
   Handlers: lib/partyMasterRoutes.js. */

const { createPartyRoutes } = require('@/lib/partyMasterRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = createPartyRoutes('customer').item;
export const GET = routes.GET;
export const PATCH = routes.PATCH;
export const DELETE = routes.DELETE;
