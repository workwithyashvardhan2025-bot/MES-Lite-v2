// End-to-end smoke test: node test.js  (uses a throwaway database)
const path = require('path'), fs = require('fs'), os = require('os');
const testStamp = Date.now();
process.env.DB_PATH = path.join(os.tmpdir(), `mes-test-${testStamp}.db`);
process.env.BACKUP_DIR = path.join(os.tmpdir(), `mes-backups-${testStamp}`);
process.env.BACKUP_KEEP = '2';
process.env.JWT_SECRET = 'test-secret';
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const app = require('./server');

(async () => {
  const server = app.listen(0);
  const base = `http://localhost:${server.address().port}/api`;
  const call = async (method, url, token, body) => {
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const ok = async (m, u, t, b) => { const r = await call(m, u, t, b); assert.ok(r.status < 300, `${m} ${u} -> ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
  const fails = async (m, u, t, b, status) => { const r = await call(m, u, t, b); assert.strictEqual(r.status, status, `${m} ${u} expected ${status}, got ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

  // two companies
  const a = await ok('POST', '/auth/register', null, { org_name: 'Acme', name: 'Ann', email: 'ann@acme.test', password: 'password1' });
  const b = await ok('POST', '/auth/register', null, { org_name: 'Beta', name: 'Bob', email: 'bob@beta.test', password: 'password1' });
  const A = a.token, B = b.token;
  await fails('POST', '/auth/register', null, { org_name: 'X', name: 'X', email: 'ann@acme.test', password: 'password1' }, 400);
  await fails('GET', '/items', null, null, 401);

  // items + BOM
  const steel = (await ok('POST', '/items', A, { sku: 'STEEL', name: 'Steel bar', uom: 'kg', type: 'raw', reorder_point: 50 })).id;
  const bolt = (await ok('POST', '/items', A, { sku: 'BOLT', name: 'Bolt', uom: 'pcs', type: 'raw' })).id;
  const widget = (await ok('POST', '/items', A, { sku: 'WIDGET', name: 'Widget', type: 'finished' })).id;
  await fails('POST', '/items', A, { sku: 'STEEL', name: 'dup' }, 400);
  await ok('PUT', `/items/${widget}/bom`, A, { lines: [{ component_id: steel, qty: 2 }, { component_id: bolt, qty: 4 }] });
  await fails('PUT', `/items/${widget}/bom`, A, { lines: [{ component_id: widget, qty: 1 }] }, 400);

  // tenant isolation
  await fails('GET', `/items/${widget}/bom`, B, null, 404);
  assert.deepStrictEqual((await ok('GET', '/items', B)), []);
  await fails('PUT', `/items/${widget}`, B, { name: 'hacked' }, 404);
  const bItem = (await ok('POST', '/items', B, { sku: 'B1', name: 'B item', type: 'finished' })).id;
  await fails('POST', '/work-orders', A, { item_id: bItem, qty: 1 }, 404);          // cross-tenant item
  await fails('POST', '/stock/movements', A, { item_id: bItem, type: 'receipt', qty: 5 }, 404);

  // stock rules
  await fails('POST', '/stock/movements', A, { item_id: steel, type: 'issue', qty: 1 }, 400);   // no stock
  await ok('POST', '/stock/movements', A, { item_id: steel, type: 'receipt', qty: 100, lot: 'L1' });
  await ok('POST', '/stock/movements', A, { item_id: bolt, type: 'receipt', qty: 100 });
  await fails('POST', '/stock/movements', A, { item_id: bolt, type: 'adjust', qty: -1 }, 400);  // note required

  // work order lifecycle
  const wo = await ok('POST', '/work-orders', A, { item_id: widget, qty: 10, due_date: '2030-01-01' });
  assert.strictEqual(wo.number, 'WO-00001');
  await fails('POST', `/work-orders/${wo.id}/start`, A, {}, 400);                               // must release first
  await fails('POST', `/work-orders/${wo.id}/release`, B, {}, 404);                             // other tenant
  await ok('POST', `/work-orders/${wo.id}/release`, A);
  await ok('POST', `/work-orders/${wo.id}/start`, A);
  await fails('POST', `/work-orders/${wo.id}/complete`, A, { produced_qty: 40 }, 400);          // needs 80 steel, have 100 -> OK; 160 bolts, have 100 -> short
  const done = await ok('POST', `/work-orders/${wo.id}/complete`, A, { produced_qty: 9, scrap_qty: 1, lot: 'W1' });
  assert.strictEqual(done.status, 'completed');
  const items = await ok('GET', '/items', A);
  const q = (sku) => items.find((i) => i.sku === sku).on_hand;
  assert.strictEqual(q('STEEL'), 80);   // 100 - 10*2
  assert.strictEqual(q('BOLT'), 60);    // 100 - 10*4
  assert.strictEqual(q('WIDGET'), 9);

  // traceability: steel lot L1 -> WO-00001 -> WIDGET lot W1 (and back again)
  const tf = await ok('GET', `/trace?item_id=${steel}&lot=L1`, A);
  assert.strictEqual(tf.forward.used_in[0].wo.number, 'WO-00001');
  assert.strictEqual(tf.forward.used_in[0].qty, 20);
  assert.strictEqual(tf.forward.used_in[0].outputs[0].lot, 'W1');
  assert.strictEqual(tf.forward.used_in[0].outputs[0].item.sku, 'WIDGET');
  const tb = await ok('GET', `/trace?item_id=${widget}&lot=W1`, A);
  assert.deepStrictEqual(tb.backward.produced_by[0].inputs.map((i) => [i.item.sku, i.lot, i.qty]).sort(),
    [['BOLT', null, 40], ['STEEL', 'L1', 20]]);
  await fails('GET', `/trace?item_id=${steel}&lot=L1`, B, null, 404);          // other tenant can't trace our lots
  await fails('GET', `/trace?item_id=${steel}&lot=NOPE`, A, null, 404);        // unknown lot
  await fails('POST', `/work-orders/${wo.id}/complete`, A, { produced_qty: 1 }, 400);          // already completed

  // quality
  const wdet = await ok('GET', `/work-orders/${wo.id}`, A);
  assert.strictEqual(wdet.status, 'completed');
  const insp = await ok('POST', '/inspections', A, { type: 'final', wo_id: wo.id, result: 'fail', notes: 'scratches', create_ncr: true });
  assert.ok(insp.ncr && insp.ncr.number === 'NCR-00001');
  await fails('POST', '/inspections', A, { type: 'final', result: 'pass' }, 400);               // needs item or WO
  await ok('POST', '/inspections', A, { type: 'incoming', item_id: steel, result: 'pass', lot: 'L1' });
  await fails('POST', `/ncrs/${insp.ncr.id}/close`, B, { corrective_action: 'x' }, 404);
  await fails('POST', `/ncrs/${insp.ncr.id}/close`, A, {}, 400);                                // action required
  await ok('POST', `/ncrs/${insp.ncr.id}/close`, A, { corrective_action: 'Re-polished' });
  // lot quality hold: failed final inspection blocks stock issue until re-inspection and release
  const lotFail = await ok('POST', '/inspections', A, { type: 'final', item_id: widget, lot: 'W1', result: 'fail', notes: 'Scratch', create_ncr: true });
  await fails('POST', '/stock/movements', A, { item_id: widget, type: 'issue', qty: 1, lot: 'W1' }, 400);
  await ok('POST', '/inspections', A, { type: 'final', item_id: widget, lot: 'W1', result: 'pass', notes: 'Re-inspection passed' });
  await ok('POST', `/ncrs/${lotFail.ncr.id}/close`, A, { corrective_action: 'Reworked and verified' });
  await ok('POST', `/lots/${widget}/W1/release`, A, {});

  // roles
  await ok('POST', '/users', A, { name: 'Op', email: 'op@acme.test', role: 'operator', password: 'password1' });
  let op = (await ok('POST', '/auth/login', null, { email: 'op@acme.test', password: 'password1' })).token;
  await fails('POST', '/items', op, { sku: 'Z', name: 'Z' }, 403);
  await fails('GET', '/users', op, null, 403);
  await fails('POST', `/ncrs/${insp.ncr.id}/close`, op, { corrective_action: 'x' }, 403);
  await ok('POST', '/stock/movements', op, { item_id: steel, type: 'receipt', qty: 1 });
  await fails('POST', '/auth/login', null, { email: 'ann@acme.test', password: 'wrongpass' }, 401);

  // dashboard + audit
  const d = await ok('GET', '/dashboard', A);
  assert.strictEqual(d.work_orders.completed, 1);
  assert.strictEqual(d.ncrs.open, 0);
  assert.strictEqual(d.inspections_30d.pass_rate, 50);
  assert.strictEqual(d.output_30d.scrap_rate, 10);
  const au = await ok('GET', '/audit', A);
  assert.ok(au.length > 10);
  assert.strictEqual((await ok('GET', '/audit', B)).every((r) => r.org_id !== 1), true);

  // FIFO across lots + default output lot + lot-aware issues
  await ok('POST', '/stock/movements', A, { item_id: steel, type: 'receipt', qty: 100, lot: 'L2' });
  await ok('POST', '/stock/movements', A, { item_id: bolt, type: 'receipt', qty: 200 });
  const wo2 = await ok('POST', '/work-orders', A, { item_id: widget, qty: 50 });
  await ok('POST', `/work-orders/${wo2.id}/release`, A);
  await ok('POST', `/work-orders/${wo2.id}/start`, A);
  const done2 = await ok('POST', `/work-orders/${wo2.id}/complete`, A, { produced_qty: 50 });   // needs 100 steel: 80 from L1 + 20 from L2
  assert.strictEqual(done2.lot, 'WO-00002');
  const t2 = await ok('GET', `/trace?item_id=${steel}&lot=L1`, A);
  assert.deepStrictEqual(t2.forward.used_in.map((u) => [u.wo.number, u.qty]), [['WO-00001', 20], ['WO-00002', 80]]);
  assert.strictEqual(t2.forward.balance, 0);
  const t3 = await ok('GET', `/trace?item_id=${steel}&lot=L2`, A);
  // FIFO order for steel is L1 (80), then the 1 kg unlotted receipt from the role test, then L2 -> L2 supplies 19
  assert.strictEqual(t3.forward.used_in[0].qty, 19);
  assert.strictEqual(t3.forward.balance, 81);
  assert.strictEqual(t3.forward.used_in[0].outputs[0].lot, 'WO-00002');
  await ok('POST', '/stock/movements', A, { item_id: widget, type: 'issue', qty: 3 });                    // oldest lot first (W1)
  await ok('POST', '/stock/movements', A, { item_id: widget, type: 'issue', qty: 2, lot: 'WO-00002' });  // specific lot
  await fails('POST', '/stock/movements', A, { item_id: widget, type: 'issue', qty: 1, lot: 'NOPE' }, 400);
  const lots = await ok('GET', `/lots?item_id=${widget}`, A);
  const bal = Object.fromEntries(lots.map((l) => [l.lot, l.balance]));
  assert.strictEqual(bal['W1'], 6);
  assert.strictEqual(bal['WO-00002'], 48);
  const tw = await ok('GET', `/trace?item_id=${widget}&lot=WO-00002`, A);
  assert.strictEqual(tw.forward.issued_total, 2);
  assert.strictEqual(tw.backward.produced_by[0].inputs.length, 4);   // steel L1, steel unlotted, steel L2, bolts unlotted

  // ---- quality hold fixes ----
  const raw2 = (await ok('POST', '/items', A, { sku: 'RAW2', name: 'Raw two', type: 'raw' })).id;
  const fg2 = (await ok('POST', '/items', A, { sku: 'FG2', name: 'Finished two', type: 'finished' })).id;
  await ok('PUT', `/items/${fg2}/bom`, A, { lines: [{ component_id: raw2, qty: 1 }] });
  await ok('POST', '/stock/movements', A, { item_id: raw2, type: 'receipt', qty: 10, lot: '50%A' });   // '%' in a lot name
  await ok('POST', '/stock/movements', A, { item_id: raw2, type: 'receipt', qty: 5, lot: 'BAD1' });
  await ok('POST', '/inspections', A, { type: 'incoming', item_id: raw2, lot: '50%A', result: 'fail', notes: 'cracked' });
  await ok('POST', '/inspections', A, { type: 'incoming', item_id: raw2, lot: 'BAD1', result: 'fail', notes: 'contaminated' });
  let dash = await ok('GET', '/dashboard', A);
  assert.deepStrictEqual(dash.held_lots.map((l) => [l.sku, l.lot, l.balance]), [['RAW2', '50%A', 10], ['RAW2', 'BAD1', 5]]);
  const wo3 = await ok('POST', '/work-orders', A, { item_id: fg2, qty: 2 });
  await ok('POST', `/work-orders/${wo3.id}/release`, A);
  await ok('POST', `/work-orders/${wo3.id}/start`, A);
  const blocked = await fails('POST', `/work-orders/${wo3.id}/complete`, A, { produced_qty: 2 }, 400);
  assert.ok(/quality hold/.test(blocked.error), 'message should mention the hold: ' + blocked.error);
  const wd = await ok('GET', `/work-orders/${wo3.id}`, A);
  assert.strictEqual(wd.materials[0].held, 15);
  assert.strictEqual(wd.materials[0].short, 2);
  // lot with '%' can be released after a passing re-inspection (used to return 500)
  await fails('POST', `/lots/${raw2}/${encodeURIComponent('50%A')}/release`, A, {}, 400);          // no passing re-inspection yet
  await ok('POST', '/inspections', A, { type: 'incoming', item_id: raw2, lot: '50%A', result: 'pass' });
  await ok('POST', `/lots/${raw2}/${encodeURIComponent('50%A')}/release`, A, {});
  assert.strictEqual((await ok('POST', `/work-orders/${wo3.id}/complete`, A, { produced_qty: 2 })).consumed[0].lot, '50%A');
  // rejecting a held lot scraps its stock
  await fails('POST', `/lots/${raw2}/BAD1/reject`, op, { reason: 'x', scrap: true }, 403);          // operators cannot
  await fails('POST', `/lots/${raw2}/BAD1/reject`, A, { scrap: true }, 400);                        // reason required
  await fails('POST', `/lots/${raw2}/${encodeURIComponent('50%A')}/reject`, A, { reason: 'x', scrap: true }, 400);   // released lot is not on hold
  const rj = await ok('POST', `/lots/${raw2}/BAD1/reject`, A, { reason: 'Contaminated, supplier notified', scrap: true });
  assert.strictEqual(rj.scrapped, 5);
  const lotsAfter = Object.fromEntries((await ok('GET', `/lots?item_id=${raw2}`, A)).map((l) => [l.lot, [l.balance, l.quality_status]]));
  assert.deepStrictEqual(lotsAfter['BAD1'], [0, 'rejected']);
  assert.deepStrictEqual(lotsAfter['50%A'], [8, 'released']);
  assert.strictEqual((await ok('GET', '/dashboard', A)).held_lots.length, 0);
  await fails('POST', `/lots/${raw2}/BAD1/reject`, B, { reason: 'x' }, 404);                       // other tenant

  // ---- CSV import / export ----
  const imp = (kind, token, csv, commit) => call('POST', `/import/${kind}`, token, { csv, commit });
  const rawGet = async (url, token) => { const r = await fetch(base + url, { headers: { Authorization: 'Bearer ' + token } }); return { status: r.status, text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(await r.arrayBuffer()), type: r.headers.get('content-type') || '' }; };
  const itemBySku = async (token, sku) => (await ok('GET', '/items', token)).find((i) => i.sku === sku);

  // bad rows are reported with spreadsheet row numbers, and nothing is written (even when commit=true)
  const badItems = 'sku,name,uom,type,reorder_point\nIMP-A,Imp A,kg,raw,5\nIMP-B,Imp B,pcs,Finished Good,0\nIMP-A,dup,pcs,raw,0\nIMP-C,,pcs,raw,0\nIMP-D,D,pcs,bogus,0\nIMP-E,E,pcs,raw,-1\n';
  let r1 = await imp('items', A, badItems, true);
  assert.strictEqual(r1.status, 200);
  assert.strictEqual(r1.body.committed, false);
  assert.deepStrictEqual(r1.body.errors.map((e) => e.row), [4, 5, 6, 7]);
  assert.strictEqual(await itemBySku(A, 'IMP-A'), undefined);

  // header problems are rejected outright
  await fails('POST', '/import/items', A, { csv: 'sku,nme\nX,Y\n' }, 400);
  await fails('POST', '/import/items', A, { csv: 'sku\nX\n' }, 400);
  await fails('POST', '/import/items', A, { csv: '' }, 400);
  await fails('POST', '/import/items', A, { csv: 'sku,name\n' }, 400);
  await fails('POST', '/import/nope', A, { csv: 'a\nb\n' }, 404);

  // Excel-style file: UTF-8 BOM, CRLF, quoted comma. Preview first, then commit.
  const goodItems = '﻿sku,name,uom,type,reorder_point\r\nIMP-A,"Imp, A",kg,raw,5\r\nIMP-B,Imp B,pcs,Finished Good,0\r\n';
  let pv = (await imp('items', A, goodItems, false)).body;
  assert.deepStrictEqual([pv.committed, pv.error_count, pv.summary.to_create, pv.summary.to_update], [false, 0, 2, 0]);
  assert.strictEqual(await itemBySku(A, 'IMP-A'), undefined);                 // preview wrote nothing
  assert.strictEqual((await imp('items', A, goodItems, true)).body.committed, true);
  assert.strictEqual((await itemBySku(A, 'IMP-A')).name, 'Imp, A');
  assert.strictEqual((await itemBySku(A, 'IMP-B')).type, 'finished');

  // re-import updates; blank cells keep current values
  const upd = (await imp('items', A, 'sku,name,uom,type,reorder_point\nIMP-A,Imp A renamed,,,9\n', true)).body;
  assert.deepStrictEqual([upd.committed, upd.summary.to_update, upd.summary.to_create], [true, 1, 0]);
  const ia = await itemBySku(A, 'IMP-A');
  assert.deepStrictEqual([ia.name, ia.uom, ia.type, ia.reorder_point], ['Imp A renamed', 'kg', 'raw', 9]);

  // semicolon-separated files work too
  assert.strictEqual((await imp('items', A, 'sku;name;uom\nIMP-S;Semi;pcs\n', false)).body.summary.to_create, 1);

  // BOM import
  const badBom = 'parent_sku,component_sku,qty\nIMP-B,IMP-A,2\nIMP-B,IMP-B,1\nIMP-B,NOPE,1\nIMP-B,IMP-A,1\nIMP-B,IMP-A,0\n';
  const bb = (await imp('bom', A, badBom, true)).body;
  assert.strictEqual(bb.committed, false);
  assert.deepStrictEqual(bb.errors.map((e) => e.row), [3, 4, 5, 6]);
  const okBom = (await imp('bom', A, 'parent_sku,component_sku,qty\nIMP-B,IMP-A,2\n', true)).body;
  assert.deepStrictEqual([okBom.committed, okBom.summary.bom_lines], [true, 1]);
  const bomRows = await ok('GET', `/items/${(await itemBySku(A, 'IMP-B')).id}/bom`, A);
  assert.deepStrictEqual(bomRows.map((l) => [l.sku, l.qty]), [['IMP-A', 2]]);

  // opening stock import (with a multi-line quoted note)
  const bs = (await imp('stock', A, 'sku,lot,qty\nIMP-A,L,-5\nNOPE,L,1\nIMP-A,L,abc\n', true)).body;
  assert.deepStrictEqual([bs.committed, bs.errors.map((e) => e.row)], [false, [2, 3, 4]]);
  assert.strictEqual((await itemBySku(A, 'IMP-A')).on_hand, 0);
  const st = (await imp('stock', A, 'sku,lot,qty,note\nIMP-A,LOT-9,25,"line one\nline two"\n', true)).body;
  assert.deepStrictEqual([st.committed, st.summary.receipts_to_record], [true, 1]);
  assert.strictEqual((await itemBySku(A, 'IMP-A')).on_hand, 25);
  const lotsImp = await ok('GET', `/lots?item_id=${ia.id}`, A);
  assert.deepStrictEqual(lotsImp.map((l) => [l.lot, l.balance]), [['LOT-9', 25]]);

  // roles and tenants
  await fails('POST', '/import/items', op, { csv: goodItems, commit: true }, 403);
  const crossBom = (await imp('bom', B, 'parent_sku,component_sku,qty\nIMP-B,IMP-A,1\n', true)).body;     // tenant B cannot see A's SKUs
  assert.strictEqual(crossBom.committed, false);
  assert.strictEqual(crossBom.error_count, 1);

  // exports
  const ex = await rawGet('/export/items', A);
  assert.strictEqual(ex.status, 200);
  assert.ok(ex.type.startsWith('text/csv'));
  assert.ok(ex.text.startsWith('﻿sku,name,uom,type,reorder_point,active\r\n'));
  assert.ok(ex.text.includes('IMP-A,Imp A renamed,kg,raw,9,1'));
  const exB = await rawGet('/export/items', B);
  assert.ok(exB.text.includes('B1') && !exB.text.includes('IMP-A'), 'export must only contain own data');
  assert.ok(!ex.text.includes('B item'));
  // an exported items/bom file imports back cleanly
  assert.strictEqual((await imp('items', A, ex.text, false)).body.error_count, 0);
  assert.strictEqual((await imp('bom', A, (await rawGet('/export/bom', A)).text, false)).body.error_count, 0);
  // formula injection: text starting with = is neutralised, negative numbers are left alone
  await ok('POST', '/items', A, { sku: 'EVIL', name: '=HYPERLINK("http://x")' });
  assert.ok((await rawGet('/export/items', A)).text.includes(`"'=HYPERLINK(""http://x"")"`));
  const mv = (await rawGet('/export/movements', A)).text;
  assert.ok(/,-\d/.test(mv) && !/'-\d/.test(mv), 'negative quantities must stay numeric');
  assert.ok(mv.includes('"line one\nline two"'));
  for (const k of ['stock', 'work-orders', 'inspections', 'ncrs', 'bom']) assert.strictEqual((await rawGet('/export/' + k, A)).status, 200, k);
  assert.ok((await rawGet('/export/stock', A)).text.includes('IMP-A,Imp A renamed,kg,LOT-9,25,pending_inspection'));
  assert.strictEqual((await rawGet('/export/audit', op)).status, 403);                       // audit export is admin only
  assert.ok((await rawGet('/export/audit', A)).text.includes('import'));
  assert.strictEqual((await rawGet('/export/nope', A)).status, 404);
  assert.strictEqual((await rawGet('/export/items', null)).status, 401);

  // ---- Tier 1 validation & hardening checks ----
  // raw items cannot be produced on a work order
  await fails('POST', '/work-orders', A, { item_id: steel, qty: 1 }, 400);
  // inactive item checks (work order, BOM, stock movement)
  const wip1 = (await ok('POST', '/items', A, { sku: 'WIP1', name: 'WIP one', type: 'wip' })).id;
  const wip2 = (await ok('POST', '/items', A, { sku: 'WIP2', name: 'WIP two', type: 'wip' })).id;
  await ok('PUT', `/items/${wip1}/bom`, A, { lines: [{ component_id: wip2, qty: 1 }] });
  await fails('PUT', `/items/${wip2}/bom`, A, { lines: [{ component_id: wip1, qty: 1 }] }, 400);        // 2-hop BOM cycle
  const cycImp = (await imp('bom', A, 'parent_sku,component_sku,qty\nWIP2,WIP1,1\n', true)).body;
  assert.strictEqual(cycImp.committed, false);
  assert.strictEqual(cycImp.errors[0].row, 2);
  const cycSameFile = (await imp('bom', A, 'parent_sku,component_sku,qty\nWIP1,WIP2,1\nWIP2,WIP1,1\n', true)).body;
  assert.strictEqual(cycSameFile.committed, false);
  assert.deepStrictEqual(cycSameFile.errors.map((e) => e.row), [3]);
  // deactivating an item blocks work orders, BOM edits, and stock movements
  await ok('PUT', `/items/${wip2}`, A, { active: false });
  await fails('POST', '/work-orders', A, { item_id: wip2, qty: 1 }, 400);
  await fails('PUT', `/items/${wip1}/bom`, A, { lines: [{ component_id: wip2, qty: 1 }] }, 400);
  await fails('PUT', `/items/${wip2}/bom`, A, { lines: [] }, 400);
  await fails('POST', '/stock/movements', A, { item_id: wip2, type: 'receipt', qty: 5 }, 400);
  // sample factory seed & Getting Started setup checklist stats
  const seedReg = await ok('POST', '/auth/register', null, { org_name: 'Starter Co', name: 'Newbie', email: 'starter@acme.test', password: 'password1' });
  const dashBefore = await ok('GET', '/dashboard', seedReg.token);
  assert.strictEqual(dashBefore.setup.items, 0);
  const seeded = await ok('POST', '/org/seed-demo', seedReg.token, {});
  assert.strictEqual(seeded.ok, true);
  await fails('POST', '/org/seed-demo', seedReg.token, {}, 400); // cannot seed twice
  const dashAfter = await ok('GET', '/dashboard', seedReg.token);
  assert.ok(dashAfter.setup.items >= 4 && dashAfter.setup.boms >= 3 && dashAfter.setup.work_orders >= 2);

  // health check, CSP, ALLOW_PUBLIC_SIGNUP guard, and token_version / logout-all revocation
  const hRes = await fetch(base.replace('/api', '') + '/health');
  assert.strictEqual(hRes.status, 200);
  assert.strictEqual((await hRes.json()).ok, true);
  assert.strictEqual((await ok('GET', '/auth/config')).allow_public_signup, true);
  process.env.ALLOW_PUBLIC_SIGNUP = 'false';
  assert.strictEqual((await ok('GET', '/auth/config')).allow_public_signup, false);
  await fails('POST', '/auth/register', null, { org_name: 'Blocked', name: 'X', email: 'blocked@test.io', password: 'password1' }, 403);
  process.env.ALLOW_PUBLIC_SIGNUP = 'true';

  const revLogin = await ok('POST', '/auth/login', null, { email: 'starter@acme.test', password: 'password1' });
  await ok('POST', '/auth/logout-all', revLogin.token, {});
  await fails('GET', '/me', revLogin.token, null, 401);
  await fails('GET', '/me', seedReg.token, null, 401);

  const reLogin = await ok('POST', '/auth/login', null, { email: 'starter@acme.test', password: 'password1' });
  const cp = await ok('POST', '/auth/change-password', reLogin.token, { current_password: 'password1', new_password: 'password2' });
  assert.ok(cp.token);
  await fails('GET', '/me', reLogin.token, null, 401);
  await ok('GET', '/me', cp.token);

  // security headers & registration rate limit (4 earlier /auth/register calls used 4 of 10 slots)
  const hdrRes = await fetch(base + '/items', { headers: { Authorization: 'Bearer ' + A } });
  assert.strictEqual(hdrRes.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(hdrRes.headers.get('x-frame-options'), 'DENY');
  assert.ok(hdrRes.headers.get('content-security-policy').includes("default-src 'self'"));
  for (let i = 0; i < 6; i++) await fails('POST', '/auth/register', null, { org_name: 'X', name: 'X', email: 'bad', password: 'short' }, 400);
  await fails('POST', '/auth/register', null, { org_name: 'X', name: 'X', email: 'new@test.io', password: 'password1' }, 429);

  // ---- Tier 2/3: WO editing, partial completion, and manual lot picking ----
  const rawPick = (await ok('POST', '/items', A, { sku: 'RPICK', name: 'Pick raw', type: 'raw' })).id;
  const fgPick = (await ok('POST', '/items', A, { sku: 'FGPICK', name: 'Pick FG', type: 'finished' })).id;
  await ok('PUT', `/items/${fgPick}/bom`, A, { lines: [{ component_id: rawPick, qty: 1 }] });
  await ok('POST', '/stock/movements', A, { item_id: rawPick, type: 'receipt', qty: 10, lot: 'OLD' });
  await ok('POST', '/stock/movements', A, { item_id: rawPick, type: 'receipt', qty: 10, lot: 'NEW' });
  const wo4 = await ok('POST', '/work-orders', A, { item_id: fgPick, qty: 5, due_date: '2030-02-01', notes: 'initial' });
  await fails('PUT', `/work-orders/${wo4.id}`, op, { qty: 6 }, 403);
  await ok('PUT', `/work-orders/${wo4.id}`, A, { qty: 8, due_date: '2030-03-01', notes: 'revised' });
  let wd4 = await ok('GET', `/work-orders/${wo4.id}`, A);
  assert.deepStrictEqual([wd4.qty, wd4.due_date, wd4.notes], [8, '2030-03-01', 'revised']);
  assert.strictEqual(wd4.materials[0].lots.length, 2);
  await ok('POST', `/work-orders/${wo4.id}/release`, A);
  await ok('POST', `/work-orders/${wo4.id}/start`, A);
  await fails('PUT', `/work-orders/${wo4.id}`, A, { qty: 9 }, 400);                                  // cannot edit in_progress
  // partial production picking newer lot explicitly instead of FIFO
  const p1 = await ok('POST', `/work-orders/${wo4.id}/produce`, op, { produced_qty: 3, scrap_qty: 1, lot: 'P-1', lot_picks: { [rawPick]: 'NEW' } });
  assert.strictEqual(p1.status, 'in_progress');
  assert.strictEqual(p1.consumed[0].lot, 'NEW');
  assert.strictEqual(p1.consumed[0].qty, 4);
  wd4 = await ok('GET', `/work-orders/${wo4.id}`, A);
  assert.strictEqual(wd4.materials[0].consumed, 4);
  // split lot pick mismatch fails, valid split succeeds and closes WO
  await fails('POST', `/work-orders/${wo4.id}/complete`, A, { produced_qty: 4, lot_picks: { [rawPick]: [{ lot: 'OLD', qty: 2 }] } }, 400);
  const p2 = await ok('POST', `/work-orders/${wo4.id}/complete`, A, { produced_qty: 4, lot: 'P-2', lot_picks: { [rawPick]: [{ lot: 'OLD', qty: 2 }, { lot: 'NEW', qty: 2 }] } });
  assert.deepStrictEqual([p2.status, p2.produced_qty, p2.scrap_qty], ['completed', 7, 1]);
  // closing an already-partially-produced WO with 0 additional output works
  const wo5 = await ok('POST', '/work-orders', A, { item_id: fgPick, qty: 2 });
  await ok('POST', `/work-orders/${wo5.id}/release`, A);
  await ok('POST', `/work-orders/${wo5.id}/start`, A);
  await ok('POST', `/work-orders/${wo5.id}/produce`, A, { produced_qty: 2, lot: 'P-5' });
  const c5 = await ok('POST', `/work-orders/${wo5.id}/complete`, A, { produced_qty: 0, scrap_qty: 0 });
  assert.deepStrictEqual([c5.status, c5.produced_qty, c5.lot], ['completed', 2, 'P-5']);

  // ---- SQLite WAL backups ----
  await fails('GET', '/ops/backups', A, null, 404);                                             // disabled without BACKUP_ADMIN_KEY
  process.env.BACKUP_ADMIN_KEY = 'ops-secret';
  await fails('GET', '/ops/backups', A, null, 403);                                             // tenant JWT cannot access
  const bkCall = async (m, u) => {
    const r = await fetch(base + u, { method: m, headers: { 'X-Backup-Key': 'ops-secret' } });
    return { status: r.status, res: r };
  };
  const b1 = await (await bkCall('POST', '/ops/backups')).res.json();
  const b2 = await (await bkCall('POST', '/ops/backups')).res.json();
  const b3 = await (await bkCall('POST', '/ops/backups')).res.json();
  assert.ok(b3.name.startsWith('mes-backup-') && b3.size > 0);
  const bkList = await (await bkCall('GET', '/ops/backups')).res.json();
  assert.strictEqual(bkList.length, 2);                                                         // pruned to BACKUP_KEEP=2
  assert.strictEqual(bkList[0].name, b3.name);
  assert.strictEqual((await bkCall('GET', '/ops/backups/..%2Fdata.db')).status, 400);
  const dl = await bkCall('GET', `/ops/backups/${b3.name}`);
  assert.strictEqual(dl.status, 200);
  const dlBuf = Buffer.from(await dl.res.arrayBuffer());
  assert.strictEqual(dlBuf.subarray(0, 15).toString('utf8'), 'SQLite format 3');
  const snapDb = new DatabaseSync(b3.path, { readOnly: true });
  assert.strictEqual(snapDb.prepare('SELECT COUNT(*) AS n FROM orgs').get().n, 3);
  snapDb.close();
  fs.rmSync(process.env.BACKUP_DIR, { recursive: true, force: true });

  // ---- change password, search & pagination ----
  await fails('POST', '/auth/change-password', op, { current_password: 'wrong', new_password: 'newpassword1' }, 400);
  await fails('POST', '/auth/change-password', op, { current_password: 'password1', new_password: 'short' }, 400);
  await ok('POST', '/auth/change-password', op, { current_password: 'password1', new_password: 'newpassword1' });
  await fails('POST', '/auth/login', null, { email: 'op@acme.test', password: 'password1' }, 401);
  op = (await ok('POST', '/auth/login', null, { email: 'op@acme.test', password: 'newpassword1' })).token;

  const page1 = await ok('GET', '/items?limit=2&offset=0', A);
  const page2 = await ok('GET', '/items?limit=2&offset=2', A);
  assert.strictEqual(page1.length, 2);
  assert.strictEqual(page2.length, 2);
  assert.notStrictEqual(page1[0].id, page2[0].id);
  assert.strictEqual((await ok('GET', '/items?q=STEEL', A)).length, 1);
  assert.strictEqual((await ok('GET', `/lots?q=${encodeURIComponent('50%A')}`, A)).length, 1);
  assert.ok((await ok('GET', '/work-orders?status=completed&q=WO-00001', A)).length === 1);
  assert.ok((await ok('GET', '/audit?q=change_password&limit=5', A)).length === 1);

  // ---- multi-level BOM explosion ----
  const rawA = (await ok('POST', '/items', A, { sku: 'M-RAWA', name: 'Raw A', type: 'raw' })).id;
  const rawB = (await ok('POST', '/items', A, { sku: 'M-RAWB', name: 'Raw B', type: 'raw' })).id;
  const subM = (await ok('POST', '/items', A, { sku: 'M-SUB', name: 'Subassembly', type: 'wip' })).id;
  const fgM = (await ok('POST', '/items', A, { sku: 'M-FG', name: 'Top assembly', type: 'finished' })).id;
  await ok('PUT', `/items/${subM}/bom`, A, { lines: [{ component_id: rawA, qty: 3 }, { component_id: rawB, qty: 4 }] });
  await ok('PUT', `/items/${fgM}/bom`, A, { lines: [{ component_id: subM, qty: 2 }, { component_id: rawA, qty: 1 }] });
  await ok('POST', '/stock/movements', A, { item_id: subM, type: 'receipt', qty: 4, lot: 'SUB-1' });
  await ok('POST', '/stock/movements', A, { item_id: rawA, type: 'receipt', qty: 10, lot: 'RA-1' });
  const exp = await ok('GET', `/items/${fgM}/bom/explode?qty=5`, A);
  assert.strictEqual(exp.has_multi_level, true);
  assert.strictEqual(exp.tree.length, 2);
  const bySku = Object.fromEntries(exp.rollup.map((r) => [r.sku, r]));
  assert.deepStrictEqual([bySku['M-RAWA'].gross_required, bySku['M-RAWA'].net_required, bySku['M-RAWA'].short], [35, 23, 13]);
  assert.deepStrictEqual([bySku['M-RAWB'].gross_required, bySku['M-RAWB'].net_required, bySku['M-RAWB'].short], [40, 24, 24]);
  const woM = await ok('POST', '/work-orders', A, { item_id: fgM, qty: 5 });
  const wdM = await ok('GET', `/work-orders/${woM.id}`, A);
  assert.strictEqual(wdM.bom_rollup.length, 2);
  assert.strictEqual((await ok('GET', `/work-orders/${wo.id}`, A)).bom_rollup.length, 0);          // 1-level WO stays empty
  await fails('GET', `/items/${fgM}/bom/explode?qty=0`, A, null, 400);
  await fails('GET', `/items/${fgM}/bom/explode`, B, null, 404);

  // ---- suppliers & purchase orders ----
  const sup = await ok('POST', '/suppliers', A, { name: 'Apex Metals', code: 'APEX', email: 'sales@apex.test' });
  await fails('POST', '/suppliers', A, { name: 'Apex Metals' }, 400);                               // duplicate
  await fails('POST', '/suppliers', op, { name: 'Other' }, 403);                                    // role check
  const po = await ok('POST', '/purchase-orders', A, { supplier_id: sup.id, expected_date: '2030-05-01', lines: [{ item_id: rawB, qty: 10, unit_cost: 2.5 }] });
  assert.strictEqual(po.number, 'PO-00001');
  await fails('GET', `/purchase-orders/${po.id}`, B, null, 404);                                    // tenant isolation
  await ok('PUT', `/purchase-orders/${po.id}`, A, { lines: [{ item_id: rawB, qty: 12, unit_cost: 2.5 }] });
  await fails('POST', `/purchase-orders/${po.id}/receive`, A, { lines: [{ line_id: 1, qty: 1 }] }, 400); // must order first
  await ok('POST', `/purchase-orders/${po.id}/order`, A);
  await fails('PUT', `/purchase-orders/${po.id}`, A, { notes: 'late edit' }, 400);                  // cannot edit ordered
  const pod1 = await ok('GET', `/purchase-orders/${po.id}`, A);
  const poLineId = pod1.lines[0].id;
  await fails('POST', `/purchase-orders/${po.id}/receive`, A, { lines: [{ line_id: poLineId, qty: 20 }] }, 400); // over-receive
  const rcv1 = await ok('POST', `/purchase-orders/${po.id}/receive`, op, { lines: [{ line_id: poLineId, qty: 5, lot: 'APEX-1' }] });
  assert.strictEqual(rcv1.status, 'partial');
  const rcv2 = await ok('POST', `/purchase-orders/${po.id}/receive`, op, { lines: [{ line_id: poLineId, qty: 7, lot: 'APEX-2' }] });
  assert.strictEqual(rcv2.status, 'received');
  const trPo = await ok('GET', `/trace?item_id=${rawB}&lot=APEX-1`, A);
  assert.strictEqual(trPo.backward.receipts[0].po_number, 'PO-00001');
  assert.strictEqual(trPo.backward.receipts[0].supplier_name, 'Apex Metals');

  // ---- customers & shipments ----
  const cust = await ok('POST', '/customers', A, { name: 'Globex Corp', code: 'GLX', email: 'recv@globex.test' });
  await fails('POST', '/customers', A, { name: 'Globex Corp' }, 400);                               // duplicate
  await fails('POST', '/customers', op, { name: 'OtherCust' }, 403);                                // role check
  // shipping a quality-held lot is blocked
  const shHold = await ok('POST', '/shipments', A, { customer_id: cust.id, lines: [{ item_id: raw2, qty: 1, lot: 'BAD1' }] });
  await fails('POST', `/shipments/${shHold.id}/ship`, A, {}, 400);
  await ok('POST', `/shipments/${shHold.id}/cancel`, A, {});
  // ship released WIDGET lot W1 -> forward trace from STEEL L1 shows customer & shipment
  const sh = await ok('POST', '/shipments', A, { customer_id: cust.id, tracking: 'TRK-99', lines: [{ item_id: widget, qty: 2, lot: 'W1' }] });
  assert.strictEqual(sh.number, 'SHP-00002');
  await fails('GET', `/shipments/${sh.id}`, B, null, 404);                                          // tenant isolation
  const shDone = await ok('POST', `/shipments/${sh.id}/ship`, op, {});
  assert.strictEqual(shDone.status, 'shipped');
  await fails('PUT', `/shipments/${sh.id}`, A, { tracking: 'LATE' }, 400);                          // cannot edit shipped
  const trShip = await ok('GET', `/trace?item_id=${steel}&lot=L1`, A);
  const w1Node = trShip.forward.used_in[0].outputs[0];
  assert.ok(w1Node.issues.some((i) => i.shipment_number === 'SHP-00002' && i.customer_name === 'Globex Corp' && i.qty === 2));

  // owner-only insights, admin isolation, multi-lingual preferences, goals, business actions & AI copilot
  assert.strictEqual(a.user.role, 'owner');
  await ok('POST', '/users', A, { name: 'Ada Admin', email: 'ada@acme.test', role: 'admin', password: 'password1' });
  const admLogin = await ok('POST', '/auth/login', null, { email: 'ada@acme.test', password: 'password1' });
  const adm = admLogin.token;
  assert.strictEqual(admLogin.user.role, 'admin');
  await fails('GET', '/insights', adm, null, 403);
  await fails('POST', '/insights/chat', adm, { question: 'Summary' }, 403);
  await fails('POST', '/insights/goals', adm, { metric: 'produced_30d', target_value: 10 }, 403);
  await fails('POST', '/insights/act', adm, { type: 'release_ready_wos' }, 403);
  await fails('POST', '/users', adm, { name: 'Second Admin', email: 'adm2@acme.test', role: 'admin', password: 'password1' }, 403);
  await fails('PUT', `/users/${a.user.id}`, adm, { active: false }, 403);
  await ok('GET', '/audit', adm);

  await ok('PUT', '/auth/language', A, { lang: 'hi' });
  const meAfterLang = await ok('GET', '/me', A);
  assert.strictEqual(meAfterLang.user.lang, 'hi');
  const loginLang = await ok('POST', '/auth/login', null, { email: 'ann@acme.test', password: 'password1' });
  assert.strictEqual(loginLang.user.lang, 'hi');

  // Create a planned WO with full available stock + hold a lot with no open NCR to exercise owner insights & actions
  const readyWo = await ok('POST', '/work-orders', A, { item_id: widget, qty: 1 });
  await ok('POST', '/stock/movements', A, { item_id: steel, type: 'receipt', qty: 5, lot: 'H-OWN' });
  await ok('POST', '/inspections', A, { type: 'incoming', item_id: steel, lot: 'H-OWN', result: 'fail', notes: 'Hold test', create_ncr: false });

  const ins = await ok('GET', '/insights', A);
  assert.ok(ins.kpis.produced_30d >= 9);
  assert.ok(ins.suggested_goals.length >= 1);
  assert.ok(ins.suggested_actions.some((x) => x.type === 'release_ready_wos'));

  await ok('POST', '/insights/goals', A, { metric: 'produced_30d', target_value: 20, title: 'Produce 20 units' });
  const insWithGoal = await ok('GET', '/insights', A);
  assert.strictEqual(insWithGoal.goals.length, 1);
  assert.strictEqual(insWithGoal.goals[0].metric, 'produced_30d');

  const actRel = await ok('POST', '/insights/act', A, { type: 'release_ready_wos' });
  assert.ok(actRel.ok && actRel.summary.includes(readyWo.number));
  const readyWoAfter = await ok('GET', `/work-orders/${readyWo.id}`, A);
  assert.strictEqual(readyWoAfter.status, 'released');

  const chatRes = await ok('POST', '/insights/chat', A, { question: 'Suggest goals and targets', lang: 'hi' });
  assert.ok(chatRes.answer && chatRes.answer.length > 10);

  // Word-boundary + multi-topic regression checks on built-in analyst ("potential" must NOT trigger Purchasing)
  const potentialGoalsChat = await ok('POST', '/insights/chat', A, { question: 'what potential business goals can I set?' });
  assert.ok(potentialGoalsChat.answer.includes('Company Goals & AI Target Suggestions'), potentialGoalsChat.answer);
  assert.ok(!potentialGoalsChat.answer.includes('Purchasing & Supplier Spend'), potentialGoalsChat.answer);

  const multiTopicChat = await ok('POST', '/insights/chat', A, { question: 'production, spend, and customer shipments' });
  assert.ok(multiTopicChat.answer.includes('Production & Work Orders'), multiTopicChat.answer);
  assert.ok(multiTopicChat.answer.includes('Purchasing & Supplier Spend'), multiTopicChat.answer);
  assert.ok(multiTopicChat.answer.includes('Customer Fulfillment & Shipments'), multiTopicChat.answer);

  // Gemini 404 auto-discovery across multiple retired models via error hint + ListModels
  const realFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GEMINI_MODEL = 'models/gemini-2.5-flash-lite';
  const geminiCalls = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      geminiCalls.push(u);
      if (u.includes('/models/gemini-2.5-flash-lite:generateContent')) {
        return new Response(JSON.stringify({ error: { message: 'This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code to use models/gemini-2.5-flash.' } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/models/gemini-2.5-flash:generateContent')) {
        return new Response(JSON.stringify({ error: { message: 'This model models/gemini-2.5-flash is also unavailable' } }), { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/v1beta/models?key=')) {
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes('/models/gemini-3-flash-preview:generateContent')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Live Gemini verified answer' }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return realFetch(url, opts);
  };
  try {
    const geminiRes = await ok('POST', '/insights/chat', A, { question: 'what potential business goals can I set?' });
    assert.strictEqual(geminiRes.mode, 'gemini');
    assert.strictEqual(geminiRes.model, 'gemini-3-flash-preview');
    assert.strictEqual(geminiRes.answer, 'Live Gemini verified answer');
    assert.strictEqual(geminiCalls.length, 4);
  } finally {
    global.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
  }

  await ok('DELETE', `/insights/goals/${insWithGoal.goals[0].id}`, A);

  // Auth config + Forgot Password + Reset Link + Google Sign-Up / Sign-In
  const crypto = require('crypto');
  const jwtLib = require('jsonwebtoken');

  const cfg0 = await ok('GET', '/auth/config');
  assert.strictEqual(cfg0.allow_public_signup, true);
  assert.strictEqual(cfg0.google_client_id, null);
  assert.strictEqual(cfg0.email_reset_enabled, false);

  // Forgot password without email configured marks reset_requested for team admin
  await ok('POST', '/auth/forgot-password', null, { email: 'ada@acme.test' });
  const teamAfterReq = await ok('GET', '/users', A);
  const adaRow = teamAfterReq.find((u) => u.email === 'ada@acme.test');
  assert.strictEqual(adaRow.reset_requested, 1);

  // Owner generates 1-time reset link for Ada (Admin cannot reset Owner)
  await fails('POST', `/users/${a.user.id}/reset-link`, adm, {}, 403);
  const admResetLink = await ok('POST', `/users/${adaRow.id}/reset-link`, A, {});
  assert.ok(admResetLink.token && admResetLink.path.includes(admResetLink.token));

  // Forgot password with Resend email provider mocked + full reset + token invalidation
  let capturedEmailBody = null;
  process.env.RESEND_API_KEY = 'test-resend-key';
  const prevFetchForAuth = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u === 'https://api.resend.com/emails') {
      capturedEmailBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return prevFetchForAuth(url, opts);
  };
  try {
    const fpRes = await ok('POST', '/auth/forgot-password', null, { email: 'ada@acme.test' });
    assert.strictEqual(fpRes.email_sent, true);
    assert.ok(capturedEmailBody && capturedEmailBody.text.includes('#/reset-password?token='));
    const emailedToken = capturedEmailBody.text.match(/Reset code:\s*([a-f0-9]+)/i)[1];

    await fails('POST', '/auth/reset-password', null, { token: 'bogus-token', new_password: 'newpassword1' }, 400);
    // Reset using full URL (tests URL token extraction too)
    await ok('POST', '/auth/reset-password', null, { token: `https://mes.test/#/reset-password?token=${emailedToken}`, new_password: 'newpassword1' });
    // Reusing reset token fails
    await fails('POST', '/auth/reset-password', null, { token: emailedToken, new_password: 'newpassword2' }, 400);
    // Old password & old JWT both invalidated
    await fails('POST', '/auth/login', null, { email: 'ada@acme.test', password: 'password1' }, 401);
    await fails('GET', '/me', adm, null, 401);
    const adaNewLogin = await ok('POST', '/auth/login', null, { email: 'ada@acme.test', password: 'newpassword1' });
    assert.strictEqual(adaNewLogin.user.role, 'admin');
  } finally {
    global.fetch = prevFetchForAuth;
    delete process.env.RESEND_API_KEY;
  }

  // Google Sign-Up (new org) & Google Sign-In (existing user link)
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'g-kid-1', use: 'sig', alg: 'RS256' };
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
  const signGoogleJwt = (claims) => jwtLib.sign(claims, privateKey, {
    algorithm: 'RS256',
    audience: 'test-google-client-id',
    issuer: 'https://accounts.google.com',
    keyid: 'g-kid-1',
    expiresIn: '5m',
  });
  global.fetch = async (url, opts) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' },
      });
    }
    return prevFetchForAuth(url, opts);
  };
  try {
    const gTokenNew = signGoogleJwt({ sub: 'gsub-gamma-1', email: 'gowner@gamma.test', email_verified: true, name: 'Gita Owner' });
    const gNeedSignup = await ok('POST', '/auth/google', null, { credential: gTokenNew });
    assert.strictEqual(gNeedSignup.needs_signup, true);
    assert.strictEqual(gNeedSignup.email, 'gowner@gamma.test');

    const gCompleted = await ok('POST', '/auth/google/complete', null, {
      signup_token: gNeedSignup.signup_token,
      org_name: 'Gamma Mfg',
      name: 'Gita Owner',
      lang: 'hi',
    });
    assert.strictEqual(gCompleted.user.role, 'owner');
    assert.strictEqual(gCompleted.user.lang, 'hi');
    const gMe = await ok('GET', '/me', gCompleted.token);
    assert.strictEqual(gMe.org, 'Gamma Mfg');

    // Password login on Google-only account returns helpful 401
    await fails('POST', '/auth/login', null, { email: 'gowner@gamma.test', password: 'anything123' }, 401);

    // Returning Google login skips signup step
    const gReturning = await ok('POST', '/auth/google', null, { credential: gTokenNew });
    assert.ok(gReturning.token && !gReturning.needs_signup);

    // Existing email/password user linking via Google Sign-In
    const gTokenAnn = signGoogleJwt({ sub: 'gsub-ann-1', email: 'ann@acme.test', email_verified: true, name: 'Ann' });
    const gAnnLogin = await ok('POST', '/auth/google', null, { credential: gTokenAnn });
    assert.strictEqual(gAnnLogin.user.id, a.user.id);
    assert.strictEqual(gAnnLogin.user.org_id, a.user.org_id);

    // ALLOW_PUBLIC_SIGNUP=false blocks brand-new Google users
    process.env.ALLOW_PUBLIC_SIGNUP = 'false';
    const gTokenStranger = signGoogleJwt({ sub: 'gsub-stranger', email: 'stranger@new.test', email_verified: true, name: 'Stranger' });
    await fails('POST', '/auth/google', null, { credential: gTokenStranger }, 403);
  } finally {
    global.fetch = prevFetchForAuth;
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.ALLOW_PUBLIC_SIGNUP;
  }

  // Role-enriched dashboard data (Owner/Admin include team_summary & recent_audit; Operator/Planner/Quality omit admin-only fields)
  const opDash = await ok('GET', '/dashboard', op);
  assert.ok(Array.isArray(opDash.active_work_orders));
  assert.ok(Array.isArray(opDash.blocked_wos));
  assert.ok(Array.isArray(opDash.draft_shipments));
  assert.ok(Array.isArray(opDash.open_pos));
  assert.ok(Array.isArray(opDash.open_ncrs));
  assert.ok(Array.isArray(opDash.pending_lots));
  assert.strictEqual(typeof opDash.pending_lots_count, 'number');
  assert.strictEqual(opDash.team_summary, undefined);
  assert.strictEqual(opDash.recent_audit, undefined);

  const adaLatest = (await ok('POST', '/auth/login', null, { email: 'ada@acme.test', password: 'newpassword1' })).token;
  const admDash = await ok('GET', '/dashboard', adaLatest);
  assert.ok(admDash.team_summary && admDash.team_summary.total >= 3);
  assert.ok(Array.isArray(admDash.recent_audit) && admDash.recent_audit.length > 0);
  await fails('GET', '/insights', adaLatest, null, 403);

  // Detailed Customer Bill / Tax Invoice workflow
  await fails('PUT', '/org/billing', op, { gstin: 'NOPE' }, 403);
  const orgBill = await ok('PUT', '/org/billing', A, { gstin: '27AAAAA0000A1Z5', address: 'Plot 7, Chakan MIDC, Pune', phone: '+91-20-5555-1234' });
  assert.strictEqual(orgBill.org_billing.gstin, '27AAAAA0000A1Z5');
  const meBill = await ok('GET', '/me', A);
  assert.strictEqual(meBill.org_billing.address, 'Plot 7, Chakan MIDC, Pune');

  const billedItem1 = (await ok('POST', '/items', A, { sku: 'PUMP-X1', name: 'Hydraulic Pump X1', uom: 'pcs', type: 'finished', unit_price: 500 })).id;
  const billedItem2 = (await ok('POST', '/items', A, { sku: 'SEAL-KIT', name: 'Seal Kit', uom: 'pcs', type: 'raw', unit_price: 150 })).id;
  await ok('POST', '/stock/movements', A, { item_id: billedItem1, type: 'receipt', qty: 10, lot: 'PX-101' });
  await ok('POST', '/stock/movements', A, { item_id: billedItem2, type: 'receipt', qty: 10, lot: 'SK-202' });
  const billCust = (await ok('POST', '/customers', A, { name: 'Bharat Engineering', gstin: '27BBBBB1111B1Z2', address: '12 Industrial Estate, Nashik', phone: '+91-253-2222' })).id;

  const billedShip = await ok('POST', '/shipments', A, {
    customer_id: billCust,
    payment_terms: 'Net 15',
    shipping_charge: 50,
    tax_label: 'GST',
    lines: [
      { item_id: billedItem1, qty: 2, lot: 'PX-101', discount_pct: 10, tax_rate: 18 }, // inherits unit_price 500 -> gross 1000, disc 100, taxable 900, tax 162, total 1062
      { item_id: billedItem2, qty: 3, unit_price: 200, discount_pct: 0, tax_rate: 5 },  // gross 600, disc 0, taxable 600, tax 30, total 630
    ],
  });
  assert.ok(billedShip.invoice_number.startsWith('INV-'));
  const shBillDraft = await ok('GET', `/shipments/${billedShip.id}`, A);
  assert.strictEqual(shBillDraft.org.gstin, '27AAAAA0000A1Z5');
  assert.strictEqual(shBillDraft.customer.gstin, '27BBBBB1111B1Z2');
  assert.strictEqual(shBillDraft.bill.subtotal, 1600);
  assert.strictEqual(shBillDraft.bill.discount_total, 100);
  assert.strictEqual(shBillDraft.bill.taxable_total, 1500);
  assert.strictEqual(shBillDraft.bill.tax_total, 192);
  assert.strictEqual(shBillDraft.bill.shipping_charge, 50);
  assert.strictEqual(shBillDraft.bill.grand_total, 1742);

  await ok('POST', `/shipments/${billedShip.id}/ship`, op, {});
  // Can still finalize invoice pricing / freight after dispatch without altering stock
  await ok('PUT', `/shipments/${billedShip.id}/invoice`, A, {
    invoice_number: 'INV-CUSTOM-09',
    payment_terms: 'Due on receipt',
    shipping_charge: 100,
    lines: [{ id: shBillDraft.lines[0].id, unit_price: 500, discount_pct: 0, tax_rate: 18 }],
  });
  const shBillAfter = await ok('GET', `/shipments/${billedShip.id}`, A);
  assert.strictEqual(shBillAfter.bill.invoice_number, 'INV-CUSTOM-09');
  assert.strictEqual(shBillAfter.bill.grand_total, 1180 + 630 + 100); // 1910
  assert.ok(shBillAfter.lines[1].dispatched_lots.some((x) => x.includes('SK-202')));

  const listShips = await ok('GET', '/shipments?q=INV-CUSTOM-09', A);
  assert.strictEqual(listShips.length, 1);
  assert.strictEqual(listShips[0].grand_total, 1910);

  // Cancelled shipment cannot have invoice edited
  const cancelShip = await ok('POST', '/shipments', A, { customer_id: billCust, lines: [{ item_id: billedItem1, qty: 1 }] });
  await ok('POST', `/shipments/${cancelShip.id}/cancel`, A, {});
  await fails('PUT', `/shipments/${cancelShip.id}/invoice`, A, { shipping_charge: 20 }, 400);

  // AI Bill Photo OCR & Multi-lingual Voice AI
  await ok('POST', '/users', A, { name: 'QA Tester', email: 'qatest@acme.test', role: 'quality', password: 'password1' });
  const qa = (await ok('POST', '/auth/login', null, { email: 'qatest@acme.test', password: 'password1' })).token;
  const sampleImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/';
  await fails('POST', '/ai/scan-bill', A, { image_base64: sampleImg }, 503); // no GEMINI_API_KEY
  await fails('POST', '/ai/scan-bill', qa, { image_base64: sampleImg }, 403); // Quality role blocked

  // Built-in deterministic voice parser (when Gemini key unset)
  const vStock = await ok('POST', '/ai/voice-parse', op, { transcript: 'Received 25 STEEL lot STL-VOICE', context: 'stock_movement', lang: 'en' });
  assert.strictEqual(vStock.mode, 'built_in');
  assert.strictEqual(vStock.parsed.intent, 'stock_movement');
  assert.strictEqual(vStock.parsed.movement_type, 'receipt');
  assert.strictEqual(vStock.parsed.item_id, steel);
  assert.strictEqual(vStock.parsed.qty, 25);
  assert.strictEqual(vStock.parsed.lot, 'STL-VOICE');

  const vInsp = await ok('POST', '/ai/voice-parse', qa, { transcript: 'Final inspection fail WIDGET lot W1 scratches open NCR', context: 'inspection', lang: 'en' });
  assert.strictEqual(vInsp.parsed.intent, 'inspection');
  assert.strictEqual(vInsp.parsed.insp_type, 'final');
  assert.strictEqual(vInsp.parsed.result, 'fail');
  assert.strictEqual(vInsp.parsed.item_id, widget);
  assert.strictEqual(vInsp.parsed.create_ncr, true);

  // Mocked Gemini multimodal Bill OCR + Hindi Audio Voice Parse (with 503 auto-failover across models)
  const fetchBeforeAi = global.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-mm-key';
  let ocrModelCalls = 0;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      if (u.includes('/v1beta/models?key=')) {
        return new Response(JSON.stringify({
          models: [
            { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u.includes(':generateContent')) {
        ocrModelCalls++;
        const body = JSON.parse(opts.body);
        const inline = body.contents?.[0]?.parts?.find((p) => p.inlineData)?.inlineData;
        if (inline && inline.mimeType === 'image/jpeg') {
          if (u.includes('gemini-2.5-flash') && ocrModelCalls === 1) {
            return new Response(JSON.stringify({ error: { message: 'High demand' } }), { status: 503, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    supplier_name: 'Metal Supply Co',
                    bill_number: 'SUP-77',
                    bill_date: '2026-12-11',
                    lines: [
                      { raw_name: 'Steel bar', matched_sku: 'STEEL', qty: 40, unit_cost: 120, lot: 'LOT-OCR-1' },
                      { raw_name: 'Copper Busbar', matched_sku: null, qty: 10, unit_cost: 350, lot: null },
                    ],
                  }),
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (inline && inline.mimeType === 'audio/webm') {
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  text: JSON.stringify({
                    transcript: 'वर्क ऑर्डर 1 पूरा 12 सही 1 स्क्रैप',
                    intent: 'complete_wo',
                    wo_number: 'WO-00001',
                    produced_qty: 12,
                    scrap_qty: 1,
                    lot: 'W-HI-1',
                    summary: 'Complete WO-00001: 12 good, 1 scrap',
                  }),
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
    }
    return fetchBeforeAi(url, opts);
  };
  try {
    const scanRes = await ok('POST', '/ai/scan-bill', A, { image_base64: sampleImg });
    assert.strictEqual(scanRes.mode, 'gemini');
    assert.strictEqual(scanRes.bill.supplier_name, 'Metal Supply Co');
    assert.strictEqual(scanRes.bill.bill_number, 'SUP-77');
    assert.strictEqual(scanRes.bill.lines.length, 2);
    assert.strictEqual(scanRes.bill.lines[0].item_id, steel);
    assert.strictEqual(scanRes.bill.lines[0].sku, 'STEEL');
    assert.strictEqual(scanRes.bill.lines[0].qty, 40);
    assert.strictEqual(scanRes.bill.lines[1].item_id, null);

    const audioVoice = await ok('POST', '/ai/voice-parse', op, { audio_base64: 'data:audio/webm;base64,GkXfo59ChoEBQveBAULygQ==', context: 'wo_complete', lang: 'hi' });
    assert.strictEqual(audioVoice.mode, 'gemini');
    assert.strictEqual(audioVoice.parsed.intent, 'complete_wo');
    assert.strictEqual(audioVoice.parsed.produced_qty, 12);
    assert.strictEqual(audioVoice.parsed.scrap_qty, 1);
    assert.strictEqual(audioVoice.parsed.lot, 'W-HI-1');
  } finally {
    global.fetch = fetchBeforeAi;
    delete process.env.GEMINI_API_KEY;
  }

  console.log('ALL TESTS PASSED');
  server.close(); process.exit(0);
})().catch((e) => { console.error('TEST FAILED:', e.stack); process.exit(1); });
