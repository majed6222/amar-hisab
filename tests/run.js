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

test('English as iPhone dictation writes it', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, I = { t: 'I' };
  const cfg = { cats: { Salary: I, Bonus: I, Food: E, Transportation: E, Mother: E, Medicine: E, Doctor: E, 'Electricity Bill': E, 'Internet Bill': E, 'Mobile Recharge': E, Shopping: E, Apparel: E, Others: { t: 'B' } }, accts: { Cash: {}, Bkash: {}, 'City Bank': {}, 'Southeast Bank Limited': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = (s, now = new Date(2026, 11, 17)) => m.exports.read(s, cfg, now).map(t => [t.k + t.m, t.c, t.a + (t.b ? '>' + t.b : ''), t.d.slice(5)].join('/') + (t.unsure ? '?' : '')).join(' ');
  for (const [s, want] of [ // 17 December 2026 is a Thursday
    ['Rickshaw 80 taka. Lunch 250 taka. Medicine 300 taka.', 'E80/Transportation/Cash/12-17 E250/Food/Cash/12-17 E300/Medicine/Cash/12-17'],
    ['Rickshaw 80 lunch 250 medicine 300', 'E80/Transportation/Cash/12-17 E250/Food/Cash/12-17 E300/Medicine/Cash/12-17'],
    ['Doctor 1000 taka last Friday', 'E1000/Doctor/Cash/12-11'], ['Doctor 1000 taka last Thursday', 'E1000/Doctor/Cash/12-10'], ['Lunch 200 on Monday', 'E200/Food/Cash/12-14'],
    ['Two days ago bus fare 40 taka', 'E40/Transportation/Cash/12-15'], ['Day before yesterday tea 30 taka', 'E30/Food/Cash/12-15'], ['A week ago shopping 1200 taka', 'E1200/Shopping/Cash/12-10'],
    ['Electricity bill 1500 taka on 10 December', 'E1500/Electricity Bill/Cash/12-10'], ['Electricity bill 1500 taka December 10th', 'E1500/Electricity Bill/Cash/12-10'], ['On the 5th internet bill 700', 'E700/Internet Bill/Cash/12-05'], ['December 10 lunch 250', 'E250/Food/Cash/12-10'],
    ['Breakfast 60 taka', 'E60/Food/Cash/12-17'], ['Groceries five hundred taka', 'E500/Food/Cash/12-17'], ['Shopping two thousand three hundred and fifty taka', 'E2350/Shopping/Cash/12-17'], ['Medicine twenty-five taka', 'E25/Medicine/Cash/12-17'], ['Lunch a hundred taka', 'E100/Food/Cash/12-17'],
    ['Lunch Tk 250, Uber $200', 'E250/Food/Cash/12-17 E200/Transportation/Cash/12-17'], ['Lunch Tk. 250 by bKash', 'E250/Food/Bkash/12-17'], ['Lunch 250 taka B cash', 'E250/Food/Bkash/12-17'],
    ['Salary received 22,000 taka City Bank', 'I22000/Salary/City Bank/12-17'], ['Transfer 5000 taka to bKash from City Bank', 'T5000//City Bank>Bkash/12-17'], ['Withdraw 5000 taka from Southeast Bank to cash', 'T5000//Southeast Bank Limited>Cash/12-17'],
    ['Lunch 250 taka tomorrow', 'E250/Food/Cash/12-17?'], ['Shopping 900 last week', 'E900/Shopping/Cash/12-17?'], ['Lunch 250 taka yesterday rickshaw 80 taka', 'E250/Food/Cash/12-17? E80/Transportation/Cash/12-16?'], ['How much did I spend', ''],
    ['নভেম্বরের ১০ তারিখে ওষুধ ৩০০ টাকা', 'E300/Medicine/Cash/11-10'], ['বিকাশে নিলাম সিটি ব্যাংক থেকে ২০০০ টাকা', 'T2000//City Bank>Bkash/12-17']
  ]) assert.equal(read(s), want, s);
assert.equal(read('৩১ তারিখে চা ৩০ টাকা', new Date(2026, 2, 5)), 'E30/Food/Cash/01-31'); assert.equal(read('tea 30 taka on the 31st', new Date(2026, 4, 2)), 'E30/Food/Cash/03-31'); return '31 sentences';
});

test('English spoken to a Bengali microphone, and category plus reason in one go', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, I = { t: 'I' }, B = { t: 'B' };
  const cfg = { cats: { Salary: I, Food: E, 'Food Panda': E, Transportation: E, Mother: E, Wife: E, Medicine: E, Doctor: E, 'Electricity Bill': E, 'Mobile Recharge': E, Shopping: E, 'Household Supplies': E, Gift: B, Others: B, 'Cat food': E }, accts: { Cash: {}, Bkash: {}, 'City Bank': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = s => m.exports.read(s, cfg, new Date(2026, 11, 17)).map(t => [t.k + t.m, t.c, t.a + (t.b ? '>' + t.b : ''), t.d.slice(8), t.n].join('/') + (t.unsure ? '?' : '')).join(' + ');
  for (const [s, want] of [
    ['ট্রান্সপোর্টেশন কস্ট ইজ ১০০ টাকা', 'E100/Transportation/Cash/17/'], ['Transportation cost is 100 taka', 'E100/Transportation/Cash/17/'], ['ট্রান্সপোর্টেশান কস্ট ওয়ান হান্ড্রেড টাকা', 'E100/Transportation/Cash/17/'],
    ['ট্রান্সপোর্টেশন ১০০ টাকা সিএনজি ভাড়া', 'E100/Transportation/Cash/17/সিএনজি ভাড়া'], ['Transportation 100 taka CNG fare', 'E100/Transportation/Cash/17/cng fare'], ['সিএনজি ভাড়া ১০০ টাকা', 'E100/Transportation/Cash/17/সিএনজি ভাড়া'],
    ['ট্রান্সপোর্টেশন ১০০ টাকা সিএনজি ভাড়া ফুড ২৫০ টাকা লাঞ্চ', 'E100/Transportation/Cash/17/সিএনজি ভাড়া + E250/Food/Cash/17/লাঞ্চ'], ['ট্রান্সপোর্টেশন ১০০ টাকা সিএনজি ভাড়া আর মেডিসিন ৩০০ টাকা বউয়ের জন্য বিকাশে', 'E100/Transportation/Cash/17/সিএনজি ভাড়া + E300/Medicine/Bkash/17/বউয়ের জন্য'],
    ['ইয়েস্টারডে শপিং টু থাউজেন্ড টাকা', 'E2000/Shopping/Cash/16/'], ['মোবাইল রিচার্জ ওয়ান ফিফটি টাকা', 'E150/Mobile Recharge/Cash/17/'], ['Lunch one fifty taka', 'E150/Food/Cash/17/lunch'], ['লাস্ট ফ্রাইডে ডক্টর ১০০০ টাকা', 'E1000/Doctor/Cash/11/'],
    ['ইলেকট্রিসিটি বিল ১৫০০ টাকা', 'E1500/Electricity Bill/Cash/17/'], ['স্যালারি রিসিভড ২২০০০ টাকা সিটি ব্যাংক', 'I22000/Salary/City Bank/17/'], ['ট্রান্সফার ৫০০০ টাকা ফ্রম সিটি ব্যাংক টু বিকাশ', 'T5000//City Bank>Bkash/17/'],
    ['বউয়ের মেডিসিন ৩০০ টাকা', 'E300/Medicine/Cash/17/বউয়ের'], ['রিকশা ৮০ টাকা বউয়ের মেডিসিন ৩০০ টাকা', 'E80/Transportation/Cash/17/রিকশা + E300/Medicine/Cash/17/বউয়ের'], ['আদার্স ৫০০ টাকা ডোর স্ট্রিপ', 'E500/Others/Cash/17/ডোর স্ট্রিপ'], ['ফুড পান্ডা ৪৫০ টাকা', 'E450/Food Panda/Cash/17/'], ['Cat food 280 taka', 'E280/Cat food/Cash/17/'], ['গিফট ৫০০ টাকা জন্মদিন', 'E500/Gift/Cash/17/জন্মদিন']
  ]) assert.equal(read(s), want, s); return '21 sentences';
});

test('bank names however the microphone spells them', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' };
  const cfg = { cats: { Food: E, 'Electricity Bill': E, Others: { t: 'B' } }, accts: { Cash: {}, Bkash: {}, 'City Bank': {}, 'Southeast Bank Limited': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = s => m.exports.read(s, cfg, new Date(2026, 11, 17)).map(t => [t.k + t.m, t.a + (t.b ? '>' + t.b : ''), t.n].join('/')).join(' + '); let n = 0;
  for (const [acct, names] of Object.entries({
    'City Bank': ['City Bank', 'Citi Bank', 'Citibank', 'CitiBank', 'citybank', 'CITI', 'C I T I Bank', 'C.I.T.Y. Bank', 'siti bank', 'Cituy Bank', 'Citee bank', 'Cities Bank', 'সিটি ব্যাংক', 'সিটিব্যাংক', 'সিটি ব্যাঙ্ক', 'সিটি ব্যাংকে', 'সিটি ব্যাংক থেকে', 'Citi Bank থেকে', 'from Citibank', 'ব্যাংক থেকে'],
    Bkash: ['bKash', 'Bikash', 'Vikas', 'B cash', 'be cash', 'বিকাশ', 'বিকাশে', 'বিক্যাশ', 'বিকাশ থেকে'], 'Southeast Bank Limited': ['Southeast Bank', 'South East Bank', 'সাউথইস্ট ব্যাংক', 'সাউথ ইস্ট ব্যাংক', 'সাউথইস্ট ব্যাঙ্ক থেকে'], Cash: ['cash', 'ক্যাশ', 'নগদ', 'ক্যাশে', 'কেশ']
  })) for (const x of names) { n++; assert.equal(read('Food 250 taka ' + x), 'E250/' + acct + '/', x); assert.equal(read('ফুড ২৫০ টাকা লাঞ্চ ' + x), 'E250/' + acct + '/লাঞ্চ', x); assert.equal(read('Food 250 taka ' + x + ' lunch'), 'E250/' + acct + '/lunch', x); }
  assert.equal(read('Transfer 5000 taka from Citibank to bKash'), 'T5000/City Bank>Bkash/'); assert.equal(read('Citibank থেকে ক্যাশ তুললাম ৫০০০ টাকা'), 'T5000/City Bank>Cash/');
  assert.equal(read('Electricity bill 1500 taka'), 'E1500/Cash/'); assert.equal(read('ইলেকট্রিসিটি বিল ১৫০০ টাকা'), 'E1500/Cash/'); assert.equal(read('Food 250 taka cashew nut'), 'E250/Cash/cashew nut'); return n + ' spellings, 3 sentences each';
});

test('microphone: Deepgram hears, Qwen understands, keys never leave the script', () => {
  const s = makeServer(), ask = ai => s.post(JSON.stringify({ key: KEY, ai })), audio = Buffer.from('RIFFsound').toString('base64'), q = { prompt: 'p', ask: 'read <<<[[HEARD]]>>> json', audio, json: true };
  assert.equal(ask(q).error, 'noai'); assert.equal(live(s).mic, false); Object.assign(s.props, { DEEPGRAM: 'SECRET1', GROQ: 'SECRET2' }); assert.equal(live(s).mic, true); assert.equal(live(s).ai, true);
  let dg = u => [200, { results: { channels: [{ alternatives: [{ transcript: ' চা $& ৩০ টাকা ' }] }] } }], gq = () => [200, { choices: [{ message: { content: '{"items":[]}' } }] }];
  s.net.reply = (u, o) => u.includes('deepgram') ? dg(u, o) : u.includes('groq') ? gq(u, o) : [500, {}];
  let r = ask(q); assert.deepEqual(r, { ok: true, heard: 'চা $& ৩০ টাকা', text: '{"items":[]}' }); const [a, b] = s.net.calls;
  assert.match(a.u, /nova-3&language=bn/); assert.match(a.u, /mip_opt_out=true/); assert.equal(Buffer.from(a.o.payload).toString(), 'RIFFsound'); assert.equal(a.o.headers.Authorization, 'Token SECRET1');
  const body = JSON.parse(b.o.payload); assert.match(body.model, /qwen/); assert.equal(body.reasoning_effort, 'none'); assert.equal(body.messages[0].content, 'read <<<চা $& ৩০ টাকা>>> json');
  dg = u => u.includes('keyterm') ? [400, {}] : [200, { results: { channels: [{ alternatives: [{ transcript: 'চা' }] }] } }]; assert.equal(ask(q).heard, 'চা'); // hints refused: try without
  gq = (u, o) => /qwen/.test(o.payload) ? [404, {}] : [200, { choices: [{ message: { content: '{}' } }] }]; assert.equal(ask(q).text, '{}'); // Qwen gone: the next model
  gq = () => [429, {}]; r = ask(q); assert.equal(r.heard, 'চা'); assert.equal(r.text, undefined); // no head: the words still arrive
  dg = () => [401, { message: 'SECRET1' }]; r = ask(q); assert.deepEqual(r, { error: 'ai', who: 'Deepgram', code: 401 }); assert.ok(!JSON.stringify([r, live(s)]).includes('SECRET'));
  s.net.calls.length = 0; assert.equal(s.post(JSON.stringify({ key: 'wrong', ai: q })).error, 'key'); assert.equal(s.net.calls.length, 0);
});

test('microphone: two Speechmatics models hear it, and their copies are deleted', () => {
  const s = makeServer(), ask = ai => s.post(JSON.stringify({ key: KEY, ai })), audio = Buffer.from('RIFFsound').toString('base64'), q = { prompt: 'p', ask: 'read <<<[[HEARD]]>>> json', audio, json: true };
  Object.assign(s.props, { SPEECHMATICS: 'SECRET1', GROQ: 'SECRET2' }); assert.equal(live(s).mic, true);
  const cfg = o => JSON.parse(o.payload.config).transcription_config, mel = o => cfg(o).model === 'melia-1', ok = { e: () => [201, { id: 'e1', status: 'done', txt: 'মেডিসিন বাবদ ৩০০\n টাকা।\n' }], m: () => [201, { id: 'm1', status: 'done', txt: 'Medicine ৩০০ টাকা' }] };
  let e = ok.e, m = ok.m, text = () => [200, 'পরে এল'], gone = () => [200, {}];
  s.net.reply = (u, o) => u.includes('groq') ? [200, { choices: [{ message: { content: '{"items":[]}' } }] }] : o.method === 'post' ? (mel(o) ? m : e)(u, o) : o.method === 'delete' ? gone(u, o) : text(u, o);
  const run = (x = q) => { s.net.calls.length = 0; return ask(x); }, deleted = () => s.net.calls.filter(c => c.o.method === 'delete').map(c => c.u.match(/jobs\/(\w+)\?/)[1]).join(), jobs = () => s.net.calls.filter(c => c.o.method === 'post' && c.u.includes('speechmatics')).map(c => cfg(c.o));
  let r = run(); assert.deepEqual(r, { ok: true, heard: 'মেডিসিন বাবদ ৩০০ টাকা।', all: ['মেডিসিন বাবদ ৩০০ টাকা।', 'Medicine ৩০০ টাকা'], text: '{"items":[]}' }); assert.equal(deleted(), 'e1,m1');
  assert.equal(JSON.parse(s.net.calls.find(c => c.u.includes('groq')).o.payload).messages[0].content, 'read <<<মেডিসিন বাবদ ৩০০ টাকা।\nMedicine ৩০০ টাকা>>> json');
  const a = s.net.calls[0]; assert.match(a.u, /wait=40&format=txt/); assert.equal(a.o.headers.Authorization, 'Bearer SECRET1'); assert.equal(Buffer.from(a.o.payload.data_file.bytes).toString(), 'RIFFsound');
  let [j, k] = jobs(); assert.deepEqual([j.model, j.language, j.language_hints, k.model, k.language, k.language_hints], ['enhanced', 'bn', undefined, 'melia-1', 'multi', ['bn', 'en']]);
  // the app tunes the hearing; anything odd in its wishes is dropped
  const EAR = new Function(html.match(/const EAR=[\s\S]*?\}\]\}\)\(\);/)[0] + 'return EAR')(); run({ ...q, ear: EAR }); [j, k] = jobs(); assert.equal(j.model, 'enhanced'); assert.equal(k.model, 'melia-1'); assert.ok(j.additional_vocab.some(x => x.content === 'পাঁচশো'));
  for (const v of [...j.additional_vocab, ...k.additional_vocab]) assert.ok(v.content.split(' ').every(w => w && w.length <= 32), v.content);
  run({ ...q, ear: [{ model: 'evil' }, null, { model: 'enhanced', language: 'x"y', words: Array(999).fill('ক') }] }); assert.equal(jobs().length, 1); assert.equal(jobs()[0].language, 'bn'); assert.equal(jobs()[0].additional_vocab.length, 300); run({ ...q, ear: 'x' }); assert.equal(jobs().length, 2);
  // one of the two failing costs nothing
  e = () => [400, {}]; r = run(); assert.equal(r.heard, 'Medicine ৩০০ টাকা'); assert.equal(r.all.length, 1); assert.equal(deleted(), 'm1');
  e = () => [201, { id: 'e1', status: 'created' }]; r = run(); assert.equal(r.heard, 'পরে এল'); assert.equal(deleted(), 'e1,m1');
  text = () => [404, {}]; r = run(); assert.deepEqual(r.all, ['Medicine ৩০০ টাকা']); assert.equal(deleted(), 'e1,m1');
  m = () => [201, { id: 'm1', status: 'rejected' }]; assert.deepEqual(run(), { error: 'ai', who: 'Speechmatics', code: 504 }); assert.equal(deleted(), 'e1,m1');
  e = ok.e; gone = () => { throw new Error('net'); }; assert.equal(run().ok, true); // failing to delete never costs the words
  e = () => [400, {}]; m = () => [401, { error: 'SECRET1' }]; r = run(); assert.deepEqual(r, { error: 'ai', who: 'Speechmatics', code: 401 });
  e = m = () => [201, { id: 'e1', status: 'done', txt: ' \n' }]; r = run(); assert.equal(r.heard, ''); assert.equal(r.text, undefined); // silence is not an error
});

test('a recording Speechmatics did not delete is tried again, and forgotten after its 7 days', () => {
  const s = makeServer(), audio = Buffer.from('x').toString('base64'); Object.assign(s.props, { SPEECHMATICS: 'SECRET1' }); let code = 500, n = 0;
  s.net.reply = (u, o) => o.method === 'delete' ? [code, {}] : [201, { id: 'j' + ++n, status: 'done', txt: 'চা ৩০' }];
  const run = () => { s.net.calls.length = 0; const r = s.post(JSON.stringify({ key: KEY, ai: { prompt: 'p', audio } })); assert.equal(r.ok, true); return s.net.calls.filter(c => c.o.method === 'delete').map(c => c.u.match(/jobs\/(\w+)/)[1]).join(); };
  assert.equal(run(), 'j1,j2'); assert.equal(live(s).left, 2); assert.equal(run(), 'j3,j4,j1,j2'); assert.equal(live(s).left, 4); assert.ok(!s.props.SM_LEFT.includes('SECRET'));
  code = 200; assert.equal(run(), 'j5,j6,j3,j4,j1,j2'); assert.equal(live(s).left, 0); code = 404; run(); assert.equal(live(s).left, 0);
  s.props.SM_LEFT = JSON.stringify([['old', Date.now() - 8 * 864e5]]); assert.equal(live(s).left, 0); s.props.SM_LEFT = 'broken'; assert.equal(live(s).left, 0);
});

test('Hindi letters in Bengali places become readable Bangla', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, P = m.exports;
  const cfg = { cats: { Food: E, Wife: E, Others: { t: 'B' } }, accts: { Cash: {}, 'City Bank': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  assert.equal(P.bn('আজকে \u09b5\u09beইফ'), 'আজকে ওয়াইফ'); assert.equal(P.bn('ফুড ওষুধ ড়ঢ়য় ৎংঃঁ ৬৬০।'), 'ফুড ওষুধ ড়ঢ়য় ৎংঃঁ ৬৬০।');
  const l = P.read('আজকে \u09b5\u09beইফ দুই হাজার টাকা সিটিব্যাংক।', cfg, new Date(2026, 11, 17)); assert.equal(l.length, 1); assert.deepEqual([l[0].k, l[0].m, l[0].c, l[0].a], ['E', 2000, 'Wife', 'City Bank']);
  for (let c = 0x980; c < 0xa00; c++) { const x = P.bn(String.fromCharCode(c)); assert.ok(!/[\u098d\u098e\u0991\u0992\u09a9\u09b1\u09b3-\u09b5\u09c5\u09c6\u09c9\u09ca]/.test(x)); }
});

test('"ফুড বাবদ" misheard as football is Food, a real football cost is left alone', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, P = m.exports;
  const cfg = { cats: { Food: E, Others: { t: 'B' } }, accts: { Cash: {}, 'City Bank': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = s => P.read(s, cfg, new Date(2026, 11, 17)).map(t => [t.k + t.m, t.c, t.a, t.d.slice(8), t.n].join('/')).join(' + ');
  assert.equal(read('রবিবার আদার্স ইনকাম 500 টাকা সিটি ব্যাংকে আর ফুটবল খরচ আজকে 450+210 ক্যাশে।'), 'I500/Others/City Bank/13/ + E660/Food/Cash/17/[split: 450+210]');
  assert.equal(read('ফুটবাবদ খরচ ২০০ টাকা'), 'E200/Food/Cash/17/'); assert.match(read('ফুটবল জার্সি ৫০০ টাকা'), /^E500\/Others\/Cash\/17\/ফুটবল জার্সি/);
});

test('sums said out loud become one entry, worked out by the app', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, P = m.exports;
  const cfg = { cats: { Food: E, Transportation: E, Medicine: E, Others: { t: 'B' } }, accts: { Cash: {}, Bkash: {}, 'City Bank': {} }, set: { defE: 'Cash', defI: 'City Bank' } };
  const read = s => P.read(s, cfg, new Date(2026, 11, 17)).map(t => [t.k + t.m, t.c, t.a, t.d.slice(8), t.n].join('/')).join(' + ');
  for (const [s, want] of [
    ['রবিবার ফুড বাবদ খরচ 660 টাকা, না 450 প্লাস 210', 'E660/Food/Cash/13/[split: 450+210]'], ['রবিবার ফুড বাবদ খরচ ৪৫০ প্লাস ২১০ টাকা', 'E660/Food/Cash/13/[split: 450+210]'], ['ফুড ৪৫০ টাকা যোগ ২১০ টাকা যোগ ৪০ টাকা বিকাশে', 'E700/Food/Bkash/17/[split: 450+210+40]'],
    ['ফুড চারশো পঞ্চাশ প্লাস দুইশো দশ টাকা', 'E660/Food/Cash/17/[split: 450+210]'], ['Food 450 plus 210 taka', 'E660/Food/Cash/17/[split: 450+210]'], ['ফুড 450+210 লাঞ্চ', 'E660/Food/Cash/17/লাঞ্চ | [split: 450+210]'],
    ['ফুড ৪৫০ আর ২১০ মোট ৬৬০ টাকা', 'E660/Food/Cash/17/[split: 450+210]'], ['ফুড ৫০০ মাইনাস ৫০ টাকা', 'E450/Food/Cash/17/[500-50]'], ['ফুড ৩টা ৫০ টাকা করে', 'E150/Food/Cash/17/[3×50]'], ['ফুড ৫০ টাকা করে ৩টা', 'E150/Food/Cash/17/[3×50]'],
    ['ফুড ৫০০ টাকা না ৬০০ টাকা', 'E600/Food/Cash/17/'], ['ফুড ৫০০ টাকা সরি ৬০০ টাকা', 'E600/Food/Cash/17/'], ['ফুড ৪৫০ প্লাস ২১০ আর রিকশা ৮০ টাকা', 'E660/Food/Cash/17/[split: 450+210] + E80/Transportation/Cash/17/রিকশা'],
    ['ফুড ৪৫০ টাকা আর রিকশা ২১০ টাকা', 'E450/Food/Cash/17/ + E210/Transportation/Cash/17/রিকশা'], ['২টা বার্গার ৩০০ টাকা', 'E300/Food/Cash/17/২টা বার্গার'.replace('২', '2')], ['ফুড ২৫০ টাকা নাস্তা', 'E250/Food/Cash/17/নাস্তা']
  ]) assert.equal(read(s), want, s);
  for (const [e, v] of [['450+210', 660], ['3*50', 150], ['(100+50)*2', 300], ['500-50', 450], ['100/3', 33.33], ['3×50', 150], ['', null], ['1+', null], ['alert(1)', null], ['1/0', null], ['2**9', null], ['450+210;x', null]]) assert.equal(P.calc(e), v, e);
});

test('works with another person\'s own list of accounts', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, P = m.exports;
  const cfg = { cats: { Food: E, Transportation: E, Family: E, Others: { t: 'B' } }, accts: { Bank: {}, Bkash: {}, Nagad: {}, Cash: {} }, set: { defE: 'Cash', defI: 'Bank' } };
  const read = s => P.read(s, cfg, new Date(2026, 11, 17)).map(t => [t.k + t.m, t.c, t.a].join('/')).join(' + ');
  assert.equal(read('ফুড ৩০০ টাকা ব্যাংক থেকে'), 'E300/Food/Bank'); assert.equal(read('Food 300 taka Nagad'), 'E300/Food/Nagad');
  assert.equal(read('আদার্স ইনকাম ৫০০ টাকা'), 'I500/Others/Bank'); assert.equal(read('ফ্যামিলি ২০০ টাকা বিকাশে'), 'E200/Family/Bkash');
  const defs = new Function('NOA', html.match(/const defs=[\s\S]*?\};\n/)[0] + 'return defs')('Unassigned'), L = (...a) => Object.fromEntries(a.map((n, o) => [n, { o }]));
  assert.deepEqual(defs({ accts: L('City Bank', 'Bkash', 'Cash', 'Unassigned') }), { defE: 'Cash', defI: 'City Bank' });
  assert.deepEqual(defs({ accts: L('Bank', 'Bkash', 'Cash', 'Unassigned') }), { defE: 'Cash', defI: 'Bank' });
  assert.deepEqual(defs({ accts: L('Unassigned', 'DBBL'), set: { defI: 'Gone' } }), { defE: 'DBBL', defI: 'DBBL' });
  assert.deepEqual(defs({ accts: L('City Bank', 'Cash', 'Unassigned'), set: { defE: 'Unassigned', defI: 'Cash' } }), { defE: 'Unassigned', defI: 'Cash' });
});

test('money said in another currency becomes taka at the day\'s rate', () => {
  const m = { exports: {} }; new Function('module', html.match(/<script id="parser">([\s\S]*?)<\/script>/)[1])(m); const E = { t: 'E' }, P = m.exports;
  const base = { cats: { Food: E, Shopping: E, Others: { t: 'B' } }, accts: { Cash: {}, Bkash: {} }, set: { defE: 'Cash', defI: 'Cash' } };
  const read = (s, fx) => P.read(s, { ...base, fx }, new Date(2026, 11, 25)).map(t => [t.k + t.m, t.c, t.n, t.unsure ? '?' : ''].join('/')).join(' + '), R = { USD: 124.89, SAR: 33.3 };
  assert.equal(read('লাঞ্চ ২০ ডলার', R), 'E2498/Food/লাঞ্চ | [20 USD × 124.89]/?'); assert.equal(read('শপিং বিশ ডলার', R), 'E2498/Shopping/[20 USD × 124.89]/?');
  assert.equal(read('Shopping 15 dollars', R), 'E1873/Shopping/[15 USD × 124.89]/?'); assert.equal(read('ফুড ৫০ রিয়াল আর রিকশা ৮০ টাকা', R).split(' + ')[0], 'E1665/Food/[50 SAR × 33.3]/?');
  assert.match(read('কেক ২ পাউন্ড ১২০০ টাকা', R), /^E1200\/Food\/[^+]*$/);
  assert.equal(read('লাঞ্চ ২০ ডলার', null), 'E20/Food/লাঞ্চ | [20 USD, রেট পাওয়া যায়নি]/?'); assert.equal(read('ফুড ৩০০ টাকা', R), 'E300/Food//');
});

(async () => { let bad = 0; for (const [n, f] of tests) try { const x = await f(); console.log('ok   ' + n + (x ? ' (' + x + ')' : '')); } catch (e) { bad++; console.log('FAIL ' + n + '\n     ' + String(e.stack).split('\n').slice(0, 12).join('\n     ')); } console.log(`\n${tests.length - bad}/${tests.length} passed`); process.exit(bad ? 1 : 0); })();
