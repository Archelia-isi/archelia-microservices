import test from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../dist/batchUtils.js';
const { summarizeTypesenseBatchImportResults } = pkg;

test('summarizeTypesenseBatchImportResults separates 404 skipped from real errors', () => {
  const res = summarizeTypesenseBatchImportResults([
    { success: true },
    { success: true },
    { success: false, code: 404, error: 'Could not find a document with that id.' },
    { success: false, code: 400, error: 'Field stock must be an int32.' },
  ]);

  assert.equal(res.successCount, 2);
  assert.equal(res.skippedNotFoundCount, 1);
  assert.equal(res.realErrorCount, 1);
  assert.equal(res.realErrorsSample.length, 1);
  assert.equal(res.realErrorsSample[0].code, 400);
});
