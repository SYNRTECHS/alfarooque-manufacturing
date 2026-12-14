'use strict';

/* Editable customer master (public.customers, shared with QuotePro and Projects).
   GET  ?q=&page=&pageSize=&status=   list and search   (View on Customers)
   POST                               create            (Add on Customers)
   Handlers: lib/partyMasterRoutes.js. Rules and storage: lib/partyMaster.js. */

const { createPartyRoutes } = require('@/lib/partyMasterRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = createPartyRoutes('customer').collection;
export const GET = routes.GET;
export const POST = routes.POST;
