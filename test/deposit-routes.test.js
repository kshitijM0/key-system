"use strict";
// Tests the HTTP handlers of the deposit feature with a small fake Supabase client (no network).
process.env.DEPOSIT_INR_PER_USD = "90";
process.env.DEPOSIT_PROCESSING_INR = "1";
process.env.UPI_ID = "shop@upi";
delete process.env.UPSTASH_REDIS_REST_URL;

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// ---- fake Supabase: just enough of the query-builder API used by lib/auto/deposits.js ----
const tables = { auto_keys: [], auto_deposits: [], auto_key_events: [] };
let idSeq = 0;
const rpcLog = [];

function builder(table) {
  const s = { table, op: "select", filters: [], patch: null, row: null, head: false, count: false, limit: null, order: null, wantRows: false };
  const api = {
    select(cols, opts) { if (s.op === "select") s.op = "select"; s.wantRows = true; if (opts && opts.head) s.head = true; if (opts && opts.count) s.count = true; s.cols = cols; return api; },
    insert(row) { s.op = "insert"; s.row = row; return api; },
    update(patch) { s.op = "update"; s.patch = patch; return api; },
    eq(col, val) { s.filters.push((r) => r[col] === val); return api; },
    order(col, o) { s.order = { col, asc: !(o && o.ascending === false) }; return api; },
    limit(n) { s.limit = n; return api; },
    maybeSingle() { s.single = "maybe"; return api; },
    single() { s.single = "one"; return api; },
    then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
  };
  function run() {
    const rows = tables[s.table];
    if (s.op === "insert") {
      if (s.table === "auto_deposits" && rows.some((r) => r.utr === s.row.utr)) return { data: null, error: { code: "23505", message: "duplicate" } };
      const row = { id: `id-${++idSeq}`, created_at: new Date().toISOString(), admin_note: null, reviewed_at: null, ...s.row };
      rows.push(row);
      return s.single ? { data: { id: row.id }, error: null } : { data: [row], error: null };
    }
    let hit = rows.filter((r) => s.filters.every((f) => f(r)));
    if (s.op === "update") {
      hit.forEach((r) => Object.assign(r, s.patch));
      return s.wantRows ? { data: hit.map((r) => ({ ...r })), error: null } : { data: null, error: null };
    }
    if (s.order) hit = [...hit].sort((a, b) => (a[s.order.col] < b[s.order.col] ? -1 : 1) * (s.order.asc ? 1 : -1));
    if (s.limit) hit = hit.slice(0, s.limit);
    if (s.head) return { data: null, error: null, count: hit.length };
    if (s.table === "auto_deposits" && s.cols && String(s.cols).includes("auto_keys")) {
      hit = hit.map((r) => ({ ...r, auto_keys: tables.auto_keys.find((k) => k.id === r.key_id) || null }));
    }
    if (s.single) return { data: hit[0] || null, error: null };
    return { data: hit.map((r) => ({ ...r })), error: null };
  }
  return api;
}
const fakeDb = {
  from: (t) => builder(t),
  rpc: async (name, args) => {
    rpcLog.push([name, args]);
    const k = tables.auto_keys.find((x) => x.id === args.p_key_id);
    if (!k || k.status === "revoked") return { data: [{ ok: false }], error: null };
    k.remaining_usd = Number(k.remaining_usd) + args.p_amount;
    k.status = "active";
    return { data: [{ ok: true, remaining: k.remaining_usd, new_status: "active" }], error: null };
  },
};

function stub(rel, exports) {
  const p = require.resolve(rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub("../lib/supabase", { getSupabaseAdmin: () => fakeDb });
stub("../lib/adminSession", { isAdminRequest: (req) => req.headers["x-test-admin"] === "1" });
const { depositRoute, depositsAdminRoute } = require("../lib/auto/deposits");

function call(handler, { method = "POST", body = {}, headers = {}, query = {} } = {}) {
  return new Promise((resolve) => {
    const out = { status: 200 };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; resolve(out); return this; } };
    handler({ method, body, headers, query, socket: {} }, res);
  });
}

const KEY = "KM-ABCD-EFGH-JKLM";
function reset() {
  tables.auto_keys.length = 0; tables.auto_deposits.length = 0; tables.auto_key_events.length = 0; rpcLog.length = 0;
  tables.auto_keys.push({ id: "key-1", key_value: KEY, remaining_usd: 0.004, initial_usd: 5, status: "exhausted", note: "Ravi" });
}

test("GET config is public and never contains secrets", async () => {
  const r = await call(depositRoute, { method: "GET" });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body.config).sort(), ["enabled", "maxUsd", "minUsd", "processingInr", "qrUrl", "ratePerUsd", "upiId", "upiName"]);
  assert.equal(r.body.config.enabled, true);
  assert.equal(r.body.config.ratePerUsd, 90);
});

test("wrong or missing key is refused; revoked keys cannot deposit", async () => {
  reset();
  assert.equal((await call(depositRoute, { body: { action: "status", key: "nope" } })).status, 401);
  assert.equal((await call(depositRoute, { body: { action: "status", key: "KM-AAAA-BBBB-CCCC" } })).status, 401);
  tables.auto_keys[0].status = "revoked";
  const r = await call(depositRoute, { body: { action: "status", key: KEY } });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "revoked");
});

test("a USED-UP key can still deposit (that is exactly when you need it)", async () => {
  reset();
  const r = await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 10, utr: "401234567890", expectedInr: 901 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.deposit.amountInr, 901);
  assert.equal(r.body.deposit.status, "pending");
  assert.equal(tables.auto_keys[0].remaining_usd, 0.004, "no balance until the admin approves");
});

test("key can be sent in the x-km-key header too; status lists masked deposits", async () => {
  reset();
  await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "111111111111" } });
  const r = await call(depositRoute, { body: { action: "status" }, headers: { "x-km-key": KEY } });
  assert.equal(r.status, 200);
  assert.equal(r.body.deposits.length, 1);
  assert.equal(r.body.deposits[0].utr, "••••••••1111");
  assert.equal(r.body.key.masked, "KM-••••-••••-JKLM");
});

test("errors come back with clear messages and codes", async () => {
  reset();
  const dup1 = await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "222222222222" } });
  assert.equal(dup1.status, 200);
  const dup2 = await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "222222222222" } });
  assert.equal(dup2.status, 409);
  assert.equal(dup2.body.code, "duplicate_utr");
  assert.equal((await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "12" } })).body.code, "bad_utr");
  assert.equal((await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 0.1, utr: "333333333333" } })).body.code, "bad_amount");
  const stale = await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "444444444444", expectedInr: 100 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "rate_changed");
  assert.equal((await call(depositRoute, { body: { action: "bogus", key: KEY } })).status, 400);
  assert.equal((await call(depositRoute, { method: "PUT" })).status, 405);
});

test("admin routes need the admin session", async () => {
  reset();
  assert.equal((await call(depositsAdminRoute, { method: "GET" })).status, 401);
  assert.equal((await call(depositsAdminRoute, { body: { action: "approve", id: "x" } })).status, 401);
});

test("admin: list, approve adds money once, double approve refused, reject works", async () => {
  reset();
  await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 10, utr: "555555555555" } });
  await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 5, utr: "666666666666" } });
  const admin = { "x-test-admin": "1" };

  const list = await call(depositsAdminRoute, { method: "GET", headers: admin });
  assert.equal(list.status, 200);
  assert.equal(list.body.deposits.length, 2);
  assert.equal(list.body.deposits[0].keyValue, KEY);
  const [first, second] = [list.body.deposits.find((d) => d.utr === "555555555555"), list.body.deposits.find((d) => d.utr === "666666666666")];

  assert.equal((await call(depositsAdminRoute, { headers: admin, body: { action: "approve", id: "not-a-uuid" } })).status, 400);

  // the fake ids are not UUIDs, so give the rows real UUIDs for the admin calls
  tables.auto_deposits.find((d) => d.utr === "555555555555").id = "11111111-1111-4111-8111-111111111111";
  tables.auto_deposits.find((d) => d.utr === "666666666666").id = "22222222-2222-4222-8222-222222222222";

  const ok = await call(depositsAdminRoute, { headers: admin, body: { action: "approve", id: "11111111-1111-4111-8111-111111111111" } });
  assert.equal(ok.status, 200);
  assert.equal(Number(tables.auto_keys[0].remaining_usd).toFixed(3), "10.004");
  assert.equal(tables.auto_keys[0].status, "active", "a used-up key becomes active again");
  assert.equal(tables.auto_key_events.length, 1);
  assert.equal(tables.auto_key_events[0].type, "topup");

  const again = await call(depositsAdminRoute, { headers: admin, body: { action: "approve", id: "11111111-1111-4111-8111-111111111111" } });
  assert.equal(again.status, 409);
  assert.equal(Number(tables.auto_keys[0].remaining_usd).toFixed(3), "10.004");

  const rej = await call(depositsAdminRoute, { headers: admin, body: { action: "reject", id: "22222222-2222-4222-8222-222222222222", note: "Not received" } });
  assert.equal(rej.status, 200);
  const status = await call(depositRoute, { body: { action: "status", key: KEY } });
  const rejected = status.body.deposits.find((d) => d.status === "rejected");
  assert.equal(rejected.note, "Not received");
  assert.equal(status.body.key.remaining, 10.004);

  const pendingOnly = await call(depositsAdminRoute, { method: "GET", headers: admin });
  assert.equal(pendingOnly.body.deposits.length, 0);
  const all = await call(depositsAdminRoute, { method: "GET", headers: admin, query: { status: "all" } });
  assert.equal(all.body.deposits.length, 2);
});

test("approving a deposit for a deactivated key puts it back to pending", async () => {
  reset();
  await call(depositRoute, { body: { action: "submit", key: KEY, amountUsd: 10, utr: "777777777777" } });
  tables.auto_deposits[0].id = "33333333-3333-4333-8333-333333333333";
  tables.auto_keys[0].status = "revoked";
  const r = await call(depositsAdminRoute, { headers: { "x-test-admin": "1" }, body: { action: "approve", id: "33333333-3333-4333-8333-333333333333" } });
  assert.equal(r.status, 409);
  assert.equal(tables.auto_deposits[0].status, "pending");
});
