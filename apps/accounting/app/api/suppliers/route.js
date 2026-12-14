'use strict';

/* Editable supplier master (qt_suppliers, shared with QuotePro and Inventory).
   GET  ?q=&page=&pageSize=&status=   list and search   (View on Suppliers)
   POST                               create            (Add on Suppliers)
   Handlers: lib/partyMasterRoutes.js. Rules and storage: lib/partyMaster.js. */

const { createPartyRoutes } = require('@/lib/partyMasterRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = createPartyRoutes('supplier').collection;
export const GET = routes.GET;
export const POST = routes.POST;
