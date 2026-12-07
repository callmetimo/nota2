// Run: node tests/data-store.test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(dir, '..', 'data-store.js'), 'utf8');

function createHarness(sheetsOverrides = {}) {
  const storage = new Map([['notaPublic_spreadsheetId', 'ss_test']]);
  const calls = [];
  const SheetsClient = {
    getSpreadsheetMeta: async () => ({
      sheets: [
        { properties: { title: 'Opex', sheetId: 0 } },
        { properties: { title: 'Invest', sheetId: 1 } },
        { properties: { title: 'Config', sheetId: 2, gridProperties: { columnCount: 15 } } },
        { properties: { title: 'EmailImport', sheetId: 6 } },
      ],
    }),
    getValues: async (ssId, range) => {
      calls.push(['getValues', range]);
      return { values: [] };
    },
    updateValues: async (ssId, range, values) => {
      calls.push(['updateValues', range, values]);
      return {};
    },
    appendValues: async (ssId, range, values) => {
      calls.push(['appendValues', range, values]);
      return {};
    },
    batchUpdate: async (ssId, requests) => {
      calls.push(['batchUpdate', requests]);
      return {};
    },
    ...sheetsOverrides,
  };

  let uuidSeq = 0;
  const ctx = {
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    crypto: { randomUUID: () => `uuid_${++uuidSeq}` },
    Auth: { ready: Promise.resolve() },
    SheetsClient,
    window: { dispatchEvent: () => {} },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    URL,
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.DataStore = DataStore;', ctx);
  return { DataStore: ctx.DataStore, calls };
}

let passed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok  ' + name);
  } catch (e) {
    console.error('FAIL  ' + name + '\n      ' + e.stack);
    process.exitCode = 1;
  }
}

await t('handleGetConfig preserves sortOrder 0 instead of falling back to row index', async () => {
  const { DataStore } = createHarness({
    getValues: async () => ({
      values: [
        ['pm', 'CIMB Niaga', '', '', '', 'FALSE', '1'],
        ['pm', 'BCA', '', '', '', 'FALSE', '0'],
      ],
    }),
  });
  const res = await DataStore.handleRequest('https://notapublic.local/api?type=config', { method: 'GET' });
  assert.equal(res.status, 'ok');
  assert.deepEqual(res.items.map(i => i.name), ['BCA', 'CIMB Niaga']);
  assert.equal(res.items[0].sortOrder, 0);
});

await t('handleGetEmailImport returns error on corrupt JSON instead of empty seen list', async () => {
  const { DataStore } = createHarness({
    getValues: async () => ({
      values: [['config', '{"sources":[]}'], ['seen', '{broken json']],
    }),
  });
  const res = await DataStore.handleRequest('https://notapublic.local/api?type=emailimport', { method: 'GET' });
  assert.equal(res.status, 'error');
  assert.match(res.message, /unreadable/i);
});

await t('handleInvest appends Invest before Opex so failed Invest append leaves no orphan Opex row', async () => {
  const { DataStore, calls } = createHarness({
    appendValues: async (ssId, range, values) => {
      calls.push(['appendValues', range, values]);
      if (range.startsWith('Invest!')) throw new Error('network drop');
      return {};
    },
  });
  await assert.rejects(
    DataStore.handleRequest('https://notapublic.local/api', {
      method: 'POST',
      body: JSON.stringify({
        type: 'invest',
        action: 'Buy',
        date: '2026-12-01',
        month: 'Dec 2026',
        stock: 'QQQ',
        stockType: 'US Stock',
        account: 'USD CIMB',
        lot: 1,
        price: 500,
        totalIdr: 8000000,
      }),
    }),
    /network drop/
  );
  assert.deepEqual(calls.filter(c => c[0] === 'appendValues').map(c => c[1]), ['Invest!A:J']);
});

await t('parseMoneyCell handles Indonesian dot-grouped, comma-grouped, and currency prefixes', async () => {
  const { DataStore } = createHarness();
  assert.equal(DataStore.parseMoneyCell('Rp 150.000.000'), 150000000);
  assert.equal(DataStore.parseMoneyCell('USD 1,250.50'), 1250.5);
  assert.equal(DataStore.parseMoneyCell('', null), null);
});

console.log(`${passed} passed`);
