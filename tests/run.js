// Run: node tests/run.js   (Node 18 or newer, nothing to install)
const assert = require('assert'), { makeServer, makePhone, KEY, html } = require('./fake-sheet.js');
const tests = [], test = (n, f) => tests.push([n, f]);
const live = s => JSON.parse(JSON.stringify(s.post(JSON.stringify({ key: KEY, ops: [] }))));
const rows = s => live(s).tx.map(t => t.slice(1).join('|')).sort();
const setup = async () => { const s = makeServer(), a = makePhone(s); await a.connect(); return { s, a, food: live(s).tx.find(t => t[3] === 'Food')[0] }; };
const E = { d: '2026-02-01', k: 'E', c: 'Food', a: 'Cash', m: 50, n: 'নাস্তা' }, T = { d: '2026-02-01', k: 'T', c: '', a: 'Bank A', b: 'Cash', m: 500 };

/* ---- findings from the code review of b07ebcc ---- */
test('a bad change never removes the old row', async () => {
  const { s, food } = await setup(), op = (id, v) => s.post(JSON.stringify({ key: KEY, ops: [{ t: 'tx', id, key: 'tx:' + id, seq: 1, v }] }));
  const before = rows(s);
  for (const v of [{ ...T, d: 'bad' }, { ...T, m: -1 }, { ...T, b: 'Bank A' }, { ...T, b: 'Nowhere' }, { ...E, d: '2026-02-31' }, { ...E, m: 'x' }, { ...E, c: 'Salary' }, { ...E, k: 'Z' }, {}]) { const r = op(food, v); assert.equal(r.errors.length, 1); assert.equal(r.errors[0].kind, 'bad'); assert.deepEqual(rows(s), before); }
  op('t1', T); const with1 = rows(s); assert.equal(op('t1', { ...E, m: 0 }).errors.length, 1); assert.deepEqual(rows(s), with1);
});
test('an entry the sheet refuses stays on the phone, is retried, and others go through', async () => {
  const { s, a } = await setup(); s.W.refuse = (n, r, c, v) => n === 'Transactions' && v[0][4] === 13;
  await a.put('x1', { ...E, m: 13 }); await a.put('x2', E); await a.S.sync();
  assert.equal(a.S.problems().length, 1); assert.equal(a.S.pending(), 1); assert.equal(a.all().x1.m, 13); assert.equal(a.errors.length, 1); assert.ok(live(s).tx.some(t => t[0] === 'x2'));
  a.restart(); assert.equal(a.all().x1.m, 13); s.W.refuse = null;
  await a.S.sync(); assert.equal(a.S.pending(), 1, 'waits before trying again'); a.later(60000); await a.S.sync(); assert.equal(a.S.pending(), 0); assert.equal(live(s).tx.filter(t => t[0] === 'x1').length, 1);
});
test('script stopped at every possible write: nothing lost, nothing doubled', async () => {
  const jobs = {
    'new expense': async (a) => a.put('n1', E), 'new transfer': async (a) => a.put('n1', T),
    'edit': async (a, f) => a.put(f, { ...E, m: 999, a: 'Bank A' }), 'expense to transfer': async (a, f) => a.put(f, T),
    'transfer to expense': async (a) => a.put('t0', E), 'delete': async (a, f) => a.del(f), 'delete transfer': async (a) => a.del('t0'),
    'restore': async (a) => a.put('gone', E), 'many at once': async (a, f) => { await a.put('n1', E); await a.del(f); await a.put('t0', E); await a.put('n2', T); }
  };
  let cuts = 0;
  for (const [name, job] of Object.entries(jobs)) {
    const prep = async () => { const x = await setup(); await x.a.put('t0', T); await x.a.put('gone', E); await x.a.S.sync(); await x.a.del('gone'); await x.a.S.sync(); x.s.revive(); return x; };
    const ref = await prep(); await job(ref.a, ref.food); await ref.a.S.sync(); const want = rows(ref.s), total = ref.s.W.writes; assert.ok(total > 0);
    for (let k = 1; k <= total; k++) {
      const x = await prep(); await job(x.a, x.food); x.s.W.cutAt = k; await x.a.S.sync(); x.s.revive(); x.a.restart(); await x.a.S.sync(); cuts++;
      assert.deepEqual(rows(x.s), want, `${name}, stopped at write ${k}`); assert.equal(x.a.S.pending(), 0); const ids = live(x.s).tx.map(t => t[0]); assert.equal(new Set(ids).size, ids.length); assert.equal(live(x.s).trash.length, live(ref.s).trash.length, `${name}: trash after write ${k}`);
    }
  }
  return cuts + ' stops';
});
/* ---- two phones ---- */
test('same entry changed on two phones: the second is told, and can choose', async () => {
  const { s, a, food } = await setup(), b = makePhone(s); await b.connect();
  await a.put(food, { ...E, m: 200 }); await b.put(food, { ...E, m: 300 }); await a.S.sync(); await b.S.sync();
  const p = b.S.problems()[0]; assert.equal(p.err.kind, 'conflict'); assert.equal(p.err.cur[5], 200); assert.equal(live(s).tx.find(t => t[0] === food)[6], 200);
  await b.S.resolve(p.key, 'mine'); assert.equal(live(s).tx.find(t => t[0] === food)[6], 300); assert.equal(b.S.pending(), 0);
  await a.put(food, { ...E, m: 400 }); await a.S.sync(); await a.S.resolve(a.S.problems()[0].key, 'drop'); assert.equal(a.all()[food].m, 300);
});
test('deleted on one phone, changed on the other', async () => {
  const { s, a, food } = await setup(), b = makePhone(s); await b.connect(); await a.del(food); await b.put(food, { ...E, m: 300 }); await a.S.sync(); await b.S.sync();
  const p = b.S.problems()[0]; assert.equal(p.err.kind, 'conflict'); assert.equal(p.err.cur, null); await b.S.resolve(p.key, 'mine'); assert.equal(live(s).tx.filter(t => t[0] === food).length, 1);
});
test('the same change made on both phones is not a conflict', async () => {
  const { s, a, food } = await setup(), b = makePhone(s); await b.connect(); await a.put(food, E); await b.put(food, E); await a.S.sync(); await b.S.sync(); assert.equal(b.S.problems().length, 0);
});
/* ---- bad network ---- */
test('answer lost after the sheet saved it: no double, no false conflict', async () => {
  const { s, a, food } = await setup(); a.net.mode = 'answer lost'; await a.put('n1', E); await a.put(food, { ...E, m: 1 }); await a.S.sync(); assert.equal(a.S.pending(), 2);
  await a.put(food, { ...E, m: 2 }); await a.put('n1', { ...E, m: 3 }); a.net.mode = 'ok'; await a.S.sync();
  assert.equal(a.S.problems().length, 0); assert.equal(a.S.pending(), 0); assert.equal(live(s).tx.find(t => t[0] === food)[6], 2); assert.equal(live(s).tx.filter(t => t[0] === 'n1').length, 1);
});
test('delete, answer lost, then undo brings it back', async () => {
  const { s, a, food } = await setup(), old = a.all()[food]; a.net.mode = 'answer lost'; await a.del(food); await a.S.sync(); await a.put(food, old); a.net.mode = 'ok'; await a.S.sync();
  assert.equal(a.S.problems().length, 0); assert.equal(live(s).tx.filter(t => t[0] === food).length, 1); assert.equal(live(s).trash.length, 0);
});
test('offline entries survive a restart', async () => {
  const { s, a } = await setup(); a.net.mode = 'down'; await a.put('n1', E); await a.S.sync(); a.restart(); assert.equal(a.all().n1.m, 50); a.net.mode = 'ok'; await a.S.sync(); assert.ok(live(s).tx.some(t => t[0] === 'n1'));
});
/* ---- the sheet itself ---- */
test('a deleted entry goes to App Trash and can come back with the same id', async () => {
  const { s, a, food } = await setup(); await a.del(food); await a.S.sync(); const t = live(s).trash; assert.equal(t.length, 1); assert.deepEqual(t[0].slice(1), ['2026-01-02', 'E', 'Food', 'Cash', '', 120, 'চা']);
  await a.put(food, { d: t[0][1], k: 'E', c: 'Food', a: 'Cash', m: 120, n: 'চা' }); await a.S.sync(); assert.equal(live(s).trash.length, 0); assert.ok(live(s).tx.some(x => x[0] === food));
});
test('rows sorted in the sheet during a save: stop, and no wrong row changes', async () => {
  const { s, a, food } = await setup(); await a.put('old', E); await a.S.sync(); await a.del('old'); await a.S.sync(); await a.put(food, { ...E, m: 777 }); let hit = false;
  s.W.onRead = (sh, r, c, h) => { if (!hit && sh.n === 'App Trash') { hit = true; const x = sh.g; const g = s.S.Transactions.g; [g[4], g[5]] = [g[5], g[4]]; } };
  await a.S.sync(); s.W.onRead = null; assert.ok(hit); assert.equal(a.S.pending(), 1); assert.ok(!live(s).tx.some(t => t[6] === 777)); await a.S.sync(); const t = live(s).tx.filter(t => t[6] === 777); assert.equal(t.length, 1); assert.equal(t[0][0], food); assert.equal(live(s).tx.length, 4);
});
test('a formula amount and an old category stay when only the account changes', async () => {
  const { s, a } = await setup(), l = live(s).tx, f = l.find(t => t[6] === 150), o = l.find(t => t[3] === 'Old name'); for (const t of [f, o]) await a.put(t[0], { d: t[1], k: 'E', c: t[3], a: 'Bank A', m: t[6] }); await a.S.sync();
  assert.equal(a.S.pending(), 0); assert.equal(s.S.Transactions.g[6][4], '=100+50'); assert.equal(s.S.Transactions.g[6][3], 'Bank A');
});
test('notes never become formulas, dates or numbers', async () => {
  const { s, a } = await setup(); const N = ['=SUM(A1)', '+5', '5/12', '007', "'x", '<b>']; for (const [i, n] of N.entries()) await a.put('n' + i, { ...E, n }); const seen = []; s.W.refuse = (t, r, c, v) => { if (t === 'Transactions' && v[0].length === 6) seen.push(v[0][5]); return false; };
  await a.S.sync(); assert.equal(seen.length, N.length); assert.ok(seen.every(x => x[0] === "'")); assert.deepEqual(N.map((_, i) => a.all()['n' + i].n), N);
});
test('dates agree between a Dhaka phone and a sheet set to US Pacific', async () => {
  const { s, a } = await setup(); for (const [i, d] of ['2026-03-08', '2026-11-01', '2026-12-31', '2027-01-01', '2028-02-29'].entries()) await a.put('d' + i, { ...E, d }); await a.S.sync(); assert.equal(a.S.pending(), 0); assert.deepEqual(live(s).tx.filter(t => t[0][0] === 'd').map(t => t[1]), ['2026-03-08', '2026-11-01', '2026-12-31', '2027-01-01', '2028-02-29']);
});
/* ---- access and limits ---- */
test('no key, a wrong key or a huge request gets nothing', () => {
  const s = makeServer(); for (const b of ['', 'x', 'null', '{}', '{"key":null}', '{"key":["' + KEY + '"]}', '{"key":"wrong"}']) { const r = s.post(b); assert.deepEqual(Object.keys(r), ['error']); }
  assert.equal(s.post(JSON.stringify({ key: KEY, ops: Array(201).fill({}) })).error, 'big'); assert.equal(s.post(JSON.stringify({ key: KEY, ops: [{ id: 'x'.repeat(700000) }] })).error, 'big'); assert.equal(s.post(JSON.stringify({ key: KEY, ops: 'x' })).error, 'bad');
  assert.equal(s.post(JSON.stringify({ key: KEY, ops: [null, {}, { t: 'zz', id: 'a' }] })).errors.length, 3);
});
/* ---- reading Bengali ---- */
test('several entries in one sentence', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const c = (t) => ({ t });
  const cfg = { cats: { Salary: c('I'), Food: c('E'), Transportation: c('E'), Mother: c('E'), Medicine: c('E'), Others: c('B') }, accts: { Cash: {}, Bkash: {}, 'City Bank': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = s => m.exports.read(s, cfg, new Date(2026, 11, 17)).map(t => t.k + t.m + t.c + '@' + t.a + '@' + t.d.slice(8)).join(' ');
  assert.equal(read('আজ বেতন পেয়েছি ২২০০০ টাকা রিকশায় ৮০ টাকা বাজারে ৫০০ টাকা'), 'I22000Salary@City Bank@17 E80Transportation@Cash@17 E500Food@Cash@17');
  assert.equal(read('গতকাল বাজারে পাঁচশো টাকা বিকাশে আর আজ রিকশায় আশি টাকা'), 'E500Food@Bkash@16 E80Transportation@Cash@17');
  assert.equal(read('১০ তারিখে ওষুধ দেড় হাজার টাকা'), 'E1500Medicine@Cash@10'); assert.equal(read('সিটি ব্যাংক থেকে ক্যাশ তুললাম ৫ হাজার টাকা'), 'T5000@City Bank@17'); assert.equal(read('আজ কেমন গেল'), '');
});

(async () => { let bad = 0; for (const [n, f] of tests) try { const x = await f(); console.log('ok   ' + n + (x ? ' (' + x + ')' : '')); } catch (e) { bad++; console.log('FAIL ' + n + '\n     ' + String(e.stack).split('\n').slice(0, 12).join('\n     ')); } console.log(`\n${tests.length - bad}/${tests.length} passed`); process.exit(bad ? 1 : 0); })();
