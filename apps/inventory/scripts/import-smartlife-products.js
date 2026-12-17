#!/usr/bin/env node
'use strict';

/* SmartLife item catalogue -> Inventory item master (inv_products).

   DRY RUN IS THE DEFAULT. Without --apply nothing is written anywhere except the CSV of the planned rows.

   Usage (from apps/inventory):
     node scripts/import-smartlife-products.js <products.json> [options]

   <products.json>  the stored SmartLife product records, saved from GET /api/smartlife/products of the Accounting
                    app (one array of records, one { "records": [...] } answer, or an array of such pages).

   Options
     --csv <file>         where to write the planned rows (default: smartlife-products-plan.csv beside the input)
     --brands <file>      SmartLife brands export (id, name): resolves brand_id to a brand name
     --categories <file>  SmartLife categories export: resolves category_id when the record has no category name
     --units <file>       SmartLife units export: resolves a unit given as an id
     --compare            dry run only: READ the target database to tell new / unchanged / changed apart
                          (needs the two environment variables below; performs SELECT only)
     --no-update          never change a product that was imported before; insert new ones only
     --batch <n>          rows per insert, 1 to 500 (default 200)
     --apply              write. Needs ALL of:
                            INV_IMPORT_SUPABASE_URL                 exactly https://yvzczhyluzkuhsnfckob.supabase.co
                            INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY    its service role key
                            --confirm-project yvzczhyluzkuhsnfckob  the project ref, typed again
                          Any other URL (another host, http, a path, a look-alike host name) is refused, for
                          --compare as well.

   The connection is taken ONLY from the two INV_IMPORT_* variables. This script does not read .env files and ignores
   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY, so the application's own configuration can never make it write.

   Quantities are not imported (see lib/smartlifeProductImport.js). Nothing is deleted. Safe to run again. */

const fs = require('fs');
const path = require('path');
const { extractRecords, planImport, planToCsv, readExisting, applyPlan, DEFAULT_BATCH, MAX_BATCH } = require('../lib/smartlifeProductImport');

function parseArgs(argv) {
  const options = { file: null, csv: null, brands: null, categories: null, units: null, compare: false, update: true, apply: false, batch: DEFAULT_BATCH, confirmProject: null };
  const valued = { '--csv': 'csv', '--brands': 'brands', '--categories': 'categories', '--units': 'units', '--batch': 'batch', '--confirm-project': 'confirmProject' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (valued[arg]) {
      if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${arg} needs a value.`);
      options[valued[arg]] = argv[i += 1];
    } else if (arg === '--apply') options.apply = true;
    else if (arg === '--compare') options.compare = true;
    else if (arg === '--no-update') options.update = false;
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else if (!options.file) options.file = arg;
    else throw new Error(`Unexpected argument ${arg}.`);
  }
  if (!options.file) throw new Error('Give the path of the SmartLife products JSON file.');
  options.batch = Number(options.batch);
  if (!Number.isInteger(options.batch) || options.batch < 1 || options.batch > MAX_BATCH) throw new Error(`--batch must be a whole number from 1 to ${MAX_BATCH}.`);
  return options;
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));

/* id -> name from a SmartLife master export. */
function lookupFrom(file) {
  if (!file) return null;
  const map = new Map();
  for (const row of extractRecords(readJson(file))) {
    if (row && row.id !== undefined && row.id !== null && row.name) map.set(String(row.id), String(row.name).trim());
  }
  return map;
}

/* The one approved target: the AL FAROOQUE Supabase project. The URL must be exactly this origin (https, this host,
   no port, no path); taking the first label of any host name accepted look-alikes such as
   https://yvzczhyluzkuhsnfckob.supabase.co.example.net. */
const APPROVED_REF = 'yvzczhyluzkuhsnfckob';
const APPROVED_ORIGIN = `https://${APPROVED_REF}.supabase.co`;

/* The target, from the two dedicated variables only. Returns null when they are not both set; throws when the URL is
   not the approved origin. */
function target(env) {
  const url = (env.INV_IMPORT_SUPABASE_URL || '').trim();
  const serviceKey = (env.INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) return null;
  let parsed;
  try { parsed = new URL(url); } catch (_) { throw new Error('INV_IMPORT_SUPABASE_URL is not a valid URL.'); }
  const bare = parsed.pathname === '/' && !parsed.search && !parsed.hash && !parsed.username && !parsed.password;
  if (parsed.origin !== APPROVED_ORIGIN || !bare || url.replace(/\/$/, '') !== APPROVED_ORIGIN) {
    throw new Error(`INV_IMPORT_SUPABASE_URL must be exactly ${APPROVED_ORIGIN}. Nothing was read or written.`);
  }
  return { url: APPROVED_ORIGIN, serviceKey, host: parsed.hostname, ref: APPROVED_REF };
}

function connect(t) {
  const { createClient } = require('@supabase/supabase-js');
  return createClient(t.url, t.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

function printPlan(plan, out) {
  const c = plan.counts;
  out(`  records in file      ${c.records}`);
  out(`  new                  ${c.new}`);
  out(`  unchanged            ${c.unchanged}`);
  out(`  changed              ${c.changed}`);
  out(`  skipped              ${c.skipped}`);
  out(`  edited in Inventory  ${c.conflicts || 0}   (those fields are kept, not overwritten; listed in the CSV)`);
  for (const [reason, n] of Object.entries(plan.skipped).sort()) out(`      ${reason.padEnd(44)} ${n}`);
  out(`  units to create      ${plan.masters.units.length}`);
  out(`  categories to create ${plan.masters.categories.length}`);
  out(`  brands to create     ${plan.masters.brands.length}`);
  const notes = Object.entries(plan.notes).sort();
  if (notes.length) {
    out('  imported with a gap (the value is left empty, nothing is made up):');
    for (const [note, n] of notes) out(`      ${note.padEnd(44)} ${n}`);
  }
}

async function main(argv, env, out) {
  const options = parseArgs(argv);
  const records = extractRecords(readJson(options.file));
  const lookups = { brands: lookupFrom(options.brands), categories: lookupFrom(options.categories), units: lookupFrom(options.units) };
  const t = target(env);

  if (options.apply) {
    if (!t) throw new Error('--apply needs INV_IMPORT_SUPABASE_URL and INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY. Nothing was written.');
    if (!options.confirmProject || options.confirmProject !== t.ref) throw new Error(`--apply needs --confirm-project ${t.ref} (the project ref of INV_IMPORT_SUPABASE_URL). Nothing was written.`);
  }
  if (options.compare && !t) throw new Error('--compare needs INV_IMPORT_SUPABASE_URL and INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY (read only).');

  const reads = options.apply || options.compare;
  const sb = reads ? connect(t) : null;
  const existing = reads ? await readExisting(sb) : {};
  const plan = planImport(records, existing, { lookups, update: options.update });

  out(options.apply ? `APPLY to ${t.host}` : 'DRY RUN: nothing is written to any database.');
  out(reads
    ? `  compared with ${existing.products.length} product(s) already in inv_products on ${t.host}`
    : '  not compared with the database (no --compare): every valid item is counted as new. inv_products was empty in production on 2026-12-14.');
  printPlan(plan, out);
  out('  QUANTITIES ARE NOT IMPORTED. Every product is created with 0 on hand. Opening stock is an accounting decision');
  out('  (opening date, valuation, opening entry); enter it afterwards as a stock document per warehouse.');
  out('  Once inv_products has rows, the Products page shows them instead of the read-only SmartLife copy, so the');
  out('  SmartLife quantities are no longer displayed there.');

  const csvPath = options.csv || path.join(path.dirname(path.resolve(options.file)), 'smartlife-products-plan.csv');
  fs.writeFileSync(csvPath, planToCsv(plan));
  out(`  planned rows written to ${csvPath}`);

  if (!options.apply) { out('Run again with --apply (see the header of this script) to write.'); return { plan, applied: null }; }
  const applied = await applyPlan(sb, plan, { batchSize: options.batch, log: line => out(`  ${line}`) });
  out(`APPLIED: ${applied.inserted} inserted, ${applied.updated} updated, ${applied.units} units, ${applied.categories} categories and ${applied.brands} brands created. Nothing deleted.`);
  if (applied.changed_since_read.length) out(`KEPT: ${applied.changed_since_read.length} product(s) changed in Inventory while the import ran were not updated (SmartLife ids ${applied.changed_since_read.join(', ')}). Run again to see them as conflicts.`);
  return { plan, applied };
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, line => console.log(line)).catch(error => {
    console.error(`import-smartlife-products: ${error.message}`);
    if (error.done) console.error(`  written before the error: ${JSON.stringify(error.done)}. Run again to continue; rows already written are recognised by their source reference.`);
    process.exit(1);
  });
}

module.exports = { parseArgs, target, main, APPROVED_ORIGIN, APPROVED_REF };
