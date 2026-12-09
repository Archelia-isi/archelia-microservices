import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  B2B_DISABLED_SKUS,
  B2B_DISABLED_PRODUCT_IDS,
  isB2bDisabledSku,
} from '../dist/b2bExclusions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('B2B_DISABLED_SKUS includes IL218.HG585 and all 7 Henergia SKUs', () => {
  assert.equal(B2B_DISABLED_SKUS.length, 7);
  assert.equal(B2B_DISABLED_PRODUCT_IDS.length, 7);
  assert.equal(isB2bDisabledSku('IL218.HG585'), true);
  assert.equal(isB2bDisabledSku(' il218.hg585 '), true);
  assert.equal(isB2bDisabledSku('cmmxojur101ybxt99k4j4s4n9'), true);
  assert.equal(isB2bDisabledSku('NORMAL.SKU.123'), false);
});

test('syncProductToTypesense and purgeDisabledB2bOnlyProductsFromTypesense exclude B2B disabled SKUs unconditionally (even if publishedOnWeb=true)', () => {
  const indexSrc = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8');
  assert.ok(
    !indexSrc.includes('if (b2bDisabled && !publishedOnWeb)'),
    'syncProductToTypesense must not bypass b2bDisabled when publishedOnWeb is true'
  );
  assert.ok(
    indexSrc.includes('if (b2bDisabled) {'),
    'syncProductToTypesense must exclude any b2bDisabled product'
  );
  assert.ok(
    !indexSrc.includes('publishedOnWeb:=false && sku:=['),
    'purgeDisabledB2bOnlyProductsFromTypesense must purge disabled SKUs regardless of publishedOnWeb'
  );
  assert.ok(
    indexSrc.includes('const products = rawProducts.filter(p => !isB2bDisabledSku(p.sku) && !isB2bDisabledSku(p.id));'),
    'runBulkSync must filter out B2B disabled SKUs before syncing'
  );
});
