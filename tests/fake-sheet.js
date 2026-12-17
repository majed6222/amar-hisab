// A small stand-in for Google Sheets and Apps Script, with made-up data. No network, no real sheet.
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const KEY = 'k'.repeat(64), OFF = 8 * 36e5; // the fake sheet's time zone is UTC-8, the phones are in Dhaka
const day = s => new Date(Date.parse(s + 'T00:00:00Z') + OFF), iso = d => new Date(d.getTime() - OFF).toISOString().slice(0, 10);

class Text { constructor(t) { this.t = t; } } // a cell forced to plain text
const plain = v => v instanceof Text ? v.t : v;

function makeServer() {
  const S = {}, net = { calls: [], reply: () => [500, {}] }, W = { writes: 0, cutAt: Infinity, dead: false, refuse: null, onRead: null };
  const alive = () => { if (W.dead) throw Error('script stopped'); };
  const write = () => { alive(); if (++W.writes >= W.cutAt) { W.dead = true; throw Error('script stopped'); } };
  class Sheet {
    constructor(n, g = []) { this.n = n; this.g = g; }
    getLastRow() { alive(); for (let i = this.g.length; i; i--) if ((this.g[i - 1] || []).some(x => plain(x) !== '' && x != null)) return i; return 0; }
    getMaxRows() { return 2000; } insertRowsAfter() { } hideSheet() { } hideColumns() { }
    deleteRow(r) { write(); this.g.splice(r - 1, 1); }
    getRange(r, c, h = 1, w = 1) {
      const s = this, get = (i, j) => (s.g[i] || [])[j] ?? '';
      const set = (i, j, v) => { while (s.g.length <= i) s.g.push([]); const R = s.g[i]; while (R.length <= j) R.push(''); R[j] = typeof v === 'string' && v[0] === "'" ? new Text(v.slice(1)) : v; };
      return {
        getValues() { alive(); if (W.onRead) W.onRead(s, r, c, h, w); return Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => { const v = get(r - 1 + i, c - 1 + j); return typeof v === 'string' && v[0] === '=' ? (v === '=100+50' ? 150 : 'OK') : plain(v); })); },
        getValue() { return this.getValues()[0][0]; },
        setValue(v) { this.setValues([[v]]); },
        setValues(a) { if (a.length !== h || a.some(x => x.length !== w)) throw Error('wrong size'); if (W.refuse && W.refuse(s.n, r, c, a)) throw Error('the sheet refused this'); write(); a.forEach((R, i) => R.forEach((v, j) => set(r - 1 + i, c - 1 + j, v))); },
        setNumberFormat() { }, getFormula: () => { const v = get(r - 1, c - 1); return typeof v === 'string' && v[0] === '=' ? v : ''; },
        getFormulas: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => { const v = get(r - 1 + i, c - 1 + j); return typeof v === 'string' && v[0] === '=' ? v : ''; })),
        copyTo(t) { t.setValue(get(r - 1, c - 1)); }
      };
    }
  }
  const pad = n => Array.from({ length: n }, () => []);
  S.Transactions = new Sheet('Transactions', [...pad(3), ['Date', 'Type', 'Category', 'Payment method', 'Amount', 'Notes', 'Check'],
    [day('2026-01-01'), 'Income', 'Salary', 'Bank A', 20000, '', '=check'], [day('2026-01-02'), 'Expense', 'Food', 'Cash', 120, 'চা', '=check'],
    [day('2026-01-03'), 'Expense', 'Travel', 'Cash', '=100+50', '', '=check'], [day('2026-01-04'), 'Expense', 'Old name', '', 75, '', '=check'],
    ['', '', '', '', '', '', '=check'], ['', '', '', '', '', '', '=check']]);
  S.Setup = new Sheet('Setup', [...pad(5), ['', '', '', '', 'Salary', 'Income', '', '', '', 'Bank A', 1000], ['', '', '', '', 'Food', 'Expense', '', '', '', 'Cash', 0], ['', '', '', '', 'Travel', 'Expense', '', '', '', 'Unassigned', 0], ['', '', '', '', 'Others', 'Both']]);
  S.Budget = new Sheet('Budget', [...pad(5), ['', 'Food', 500], ['', 'Travel', 300]]);
  const props = { KEY };
  const ctx = {
    SpreadsheetApp: { flush: alive, getActiveSpreadsheet: () => ({ getSheetByName: n => S[n] || null, insertSheet: n => S[n] = new Sheet(n), getNumSheets: () => 3, getSpreadsheetTimeZone: () => 'x' }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => props[k] = v }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() { } }) }, CacheService: { getScriptCache: () => ({ get: () => null, put() { } }) },
    ContentService: { MimeType: { JSON: 1 }, createTextOutput: t => ({ t, setMimeType() { return this; } }) },
    console: { log() {} },
    UrlFetchApp: (() => { const one = (u, o) => { net.calls.push({ u, o }); const [c, j] = net.reply(u, o); return { getResponseCode: () => c, getContentText: () => typeof j === 'string' ? j : JSON.stringify(j) }; }; return { fetch: one, fetchAll: l => l.map(o => one(o.url, o)) }; })(),
    Utilities: { newBlob: (bytes, type, name) => ({ bytes, type, name }), base64Decode: x => [...Buffer.from(x, 'base64')], getUuid: () => crypto.randomUUID(), formatDate: iso, parseDate: day }
  };
  vm.createContext(ctx); vm.runInContext(fs.readFileSync(path.join(__dirname, '../Code.gs.txt'), 'utf8'), ctx);
  return { S, W, net, props, day, post: body => JSON.parse(ctx.doPost({ postData: { contents: body } }).t), revive() { W.dead = false; W.cutAt = Infinity; W.writes = 0; } };
}

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const storeSource = html.slice(html.indexOf('const Store=('), html.indexOf('/* Speech: live'));
// One phone: the app's real Store, with its own storage and a network that can be broken.
function makePhone(server) {
  const mem = {}, net = { mode: 'ok' }, errors = []; let clock = Date.now();
  const ctx = {
    localStorage: { getItem: k => mem[k] ?? null, setItem: (k, v) => { mem[k] = String(v); }, removeItem: k => delete mem[k] },
    navigator: { onLine: true }, structuredClone, setTimeout: () => 0, clearTimeout() { }, AbortSignal: { timeout: () => undefined }, Date: class extends Date { static now() { return clock; } },
    fetch: async (u, o) => { if (net.mode === 'down') throw new TypeError('offline'); let r; try { r = server.post(o.body); } catch (e) { throw new TypeError('lost'); } if (server.W.dead || net.mode === 'answer lost') throw new TypeError('lost'); return { json: async () => r }; }
  };
  let S; const boot = () => { vm.createContext(ctx); S = vm.runInContext('(()=>{' + storeSource + ';return Store})()', ctx); S.onErrors(l => errors.push(...l)); };
  boot();
  return {
    net, errors, mem, get S() { return S; }, connect: () => S.connect('https://x/exec#' + KEY), restart() { boot(); }, later(ms) { clock += ms; },
    put: (id, v) => S.db.doc('months/' + v.d.slice(0, 7)).update({ t: { [id]: { b: '', n: '', ...v, x: 0 } } }),
    del(id) { const v = this.all()[id]; return S.db.doc('months/' + v.d.slice(0, 7)).update({ t: { [id]: { ...v, x: 1 } } }); },
    all() { const o = {}; S.db.collection('months').onSnapshot(s => s.docs.forEach(d => Object.assign(o, d.data().t))); return o; }
  };
}
module.exports = { makeServer, makePhone, KEY, html };
