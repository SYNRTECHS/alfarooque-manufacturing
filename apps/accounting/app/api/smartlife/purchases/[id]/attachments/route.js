'use strict';

/* Attachments of one imported SmartLife purchase invoice: GET lists them (View), POST uploads one file as multipart/form-data (Edit).
   Rules and handlers: lib/attachmentsRoutes.js, lib/attachments.js. */

const handlers = require('@/lib/attachmentsRoutes').collection('purchase_invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;
