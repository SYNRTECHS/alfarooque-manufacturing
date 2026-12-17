'use strict';

/* The SmartLife HR mapping (lib/hrImportMap.js): the parts that hold whatever SmartLife's format turns out to be.
   Field selectors are still TODO against the real capture; these tests use a made-up record. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { mapSmartLifeEmployee, date, amount, SOURCE_SYSTEM } = require('./hrImportMap');

const UNIT = '66666666-6666-4666-8666-666666666666';

test('source identity, snapshot and unresolved references', () => {
  const record = { id: 501, code: 'S-501', name: ' Test Imported ', department_id: 9, branch_id: 3, salary: '3,250.505', hire_date: '05/01/2024', gender: 'M' };
  const { payload, unresolved, unmapped } = mapSmartLifeEmployee(record, { department: id => (id === '9' ? UNIT : null) });
  assert.deepEqual([SOURCE_SYSTEM, payload.source_system, payload.source_record_id, payload.source_snapshot], ['smartlife_hr', 'smartlife_hr', '501', record]);
  assert.deepEqual([payload.full_name, payload.employee_number, payload.department_id, payload.basic_salary, payload.hire_date, payload.gender],
    ['Test Imported', 'S-501', UNIT, 3250.51, '2024-01-05', 'male']);
  assert.equal('branch_id' in payload, false, 'an unknown unit is left empty, never invented');
  assert.deepEqual(unresolved, [{ field: 'branch_id', source_id: '3' }]);
  assert.deepEqual(unmapped, []);
  assert.equal('platform_user_id' in payload, false);
  assert.equal(Object.values(payload).includes(undefined), false, 'missing fields are left out, so they never overwrite stored values');
});

test('records that cannot be imported safely are refused; unknown codes are reported', () => {
  assert.throws(() => mapSmartLifeEmployee({ name: 'Test' }), /no id/);
  assert.throws(() => mapSmartLifeEmployee({ id: 7 }), /no name/);
  const { payload, unmapped } = mapSmartLifeEmployee({ id: 8, name: 'Test', gender: 'unknown-code', status: 'terminated', termination_date: '2025-06-30' });
  assert.deepEqual(unmapped, [{ field: 'gender', value: 'unknown-code' }]);
  assert.deepEqual([payload.status, payload.termination_date, 'gender' in payload], ['terminated', '2025-06-30', false]);
  assert.deepEqual([date('2026-02-03T10:00:00Z'), date('garbage'), amount('-1'), amount('')], ['2026-02-03', undefined, undefined, undefined]);
});
