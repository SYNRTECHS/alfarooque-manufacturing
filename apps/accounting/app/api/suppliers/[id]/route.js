'use strict';

/* One supplier of the editable master.
   GET                                    read         (View on Suppliers)
   PATCH  { ...fields, updated_at }       update       (Edit on Suppliers); a stale updated_at answers 409
   PATCH  ?action=reactivate              reactivate   (Delete on Suppliers)
   DELETE ?updated_at=                    deactivate   (Delete on Suppliers); the row is kept, never deleted
   Handlers: lib/partyMasterRoutes.js. */

const { createPartyRoutes } = require('@/lib/partyMasterRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = createPartyRoutes('supplier').item;
export const GET = routes.GET;
export const PATCH = routes.PATCH;
export const DELETE = routes.DELETE;
