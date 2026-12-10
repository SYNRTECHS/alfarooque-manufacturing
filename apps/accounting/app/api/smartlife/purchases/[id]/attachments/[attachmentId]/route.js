'use strict';

/* One attachment of one imported SmartLife purchase invoice: GET streams the file to a signed-in user with View (download, never a public
   address), DELETE soft-deletes it (Delete). Rules and handlers: lib/attachmentsRoutes.js, lib/attachments.js. */

const handlers = require('@/lib/attachmentsRoutes').item('purchase_invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const DELETE = handlers.DELETE;
