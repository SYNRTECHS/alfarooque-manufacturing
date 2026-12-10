'use strict';

/* Attachments of one native purchase bill: GET lists them (View), POST uploads one file as multipart/form-data (Edit).
   Rules and handlers: lib/attachmentsRoutes.js, lib/attachments.js. */

const handlers = require('@/lib/attachmentsRoutes').collection('bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;
