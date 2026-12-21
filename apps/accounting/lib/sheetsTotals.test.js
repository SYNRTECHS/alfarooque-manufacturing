'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { buildXlsx } = require('./sheets');

async function read(buf) { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb.worksheets[0]; }

test('totals rows are written under the data, bold, with money format and the label in the first free column', async () => {
  const columns = [{ key: 'no', header: 'No' }, { key: 'debit', header: 'Debit', money: true }, { key: 'credit', header: 'Credit', money: true }, { key: 'balance', header: 'Balance', money: true }];
  const rows = [{ no: 'A', debit: 10.1234, credit: 0, balance: 10.1234 }, { no: 'B', debit: 0, credit: 4, balance: 6.1234 }];
  const ws = await read(await buildXlsx({ sheetName: 'T', columns, rows, totalsRows: [
    { label: 'Movement', values: { debit: 10.1234, credit: 4 } }, { label: 'Closing', values: { balance: 6.1234 } }] }));
  assert.equal(ws.rowCount, 5);
  const t1 = ws.getRow(4), t2 = ws.getRow(5);
  assert.equal(t1.getCell(1).value, 'Movement');
  assert.equal(t1.getCell(2).value, 10.1234);   // stored precision kept
  assert.equal(t1.getCell(2).numFmt, '#,##0.00');
  assert.equal(t1.getCell(1).font.bold, true);
  assert.equal(t2.getCell(1).value, 'Closing');
  assert.equal(t2.getCell(4).value, 6.1234);
});

test('no totals rows leaves the sheet unchanged', async () => {
  const ws = await read(await buildXlsx({ sheetName: 'T', columns: [{ key: 'a', header: 'A' }], rows: [{ a: 'x' }] }));
  assert.equal(ws.rowCount, 2);
});
