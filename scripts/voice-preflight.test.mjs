import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preflightVoiceHistory } from './voice-preflight.mjs';

test('preflight counts old records, unlinked units, unexpected input and missing references without copying content', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`create table sales(id,cashier_id);create table sale_lines(sale_id,product_id,unit_level,qty_base);
      create table users(id);create table ops(type,actor_user_id,payload);
      insert into sales values ('s','c');insert into sale_lines values ('s','p','tablet',2);
      insert into ops values ('setting.changed','c','{"key":"voiceSale.enabled","value":false}');`);
    const line = {
      productId: 'p',
      finalUnitLevel: 'tablet',
      heardQtyBase: 2,
      finalQtyBase: 2,
      productChanged: false,
      qtyChanged: false,
      matchRank: 1,
      flags: [],
      approverUserId: null,
    };
    const current = {
      version: 2,
      saleId: 's',
      at: '2026-12-18T09:00:00Z',
      input: 'typed',
      lines: [line],
    };
    const add = (data) =>
      db.prepare("insert into ops values ('voice_sale.recorded','c',?)").run(JSON.stringify(data));
    add(current);
    add({
      ...current,
      version: undefined,
      lines: [{ ...line, flags: ['context_child'], finalUnitLevel: 'Strip 10' }],
    });
    add({ ...current, saleId: 'absent', lines: [{ ...line, approverUserId: 'absent' }] });
    add({ ...current, unexpected: 'fixture' });
    db.exec('pragma query_only=ON;pragma trusted_schema=OFF;');
    assert.deepEqual(preflightVoiceHistory(db), {
      settingChanges: 1,
      entries: 4,
      historical: 1,
      context: 1,
      unsupported: 1,
      duplicate: 1,
      unlinked: 2,
      unknownApprover: 1,
    });
  } finally {
    db.close();
  }
});
