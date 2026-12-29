"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const d = require("../lib/auto/depositsCore");

const CFG = d.getConfig({ DEPOSIT_INR_PER_USD: "90", DEPOSIT_PROCESSING_INR: "1", DEPOSIT_MIN_USD: "1", DEPOSIT_MAX_USD: "500", UPI_ID: "me@upi", UPI_NAME: "KM" });
const KEY = { id: "key-1", key_value: "KM-AAAA-BBBB-CCCC", remaining_usd: "2.5", status: "active" };

function memoryStore({ creditOk = true, creditThrows = false } = {}) {
  const rows = new Map();
  let n = 0;
  const events = [];
  const balance = { v: 2.5 };
  return {
    rows, events, balance,
    async countPending(keyId) { return [...rows.values()].filter((r) => r.key_id === keyId && r.status === "pending").length; },
    async insertDeposit(row) {
      if ([...rows.values()].some((r) => r.utr === row.utr)) return { duplicate: true };
      const id = `dep-${++n}`;
      rows.set(id, { id, created_at: new Date().toISOString(), admin_note: null, reviewed_at: null, ...row });
      return { id };
    },
    async listForKey(keyId) { return [...rows.values()].filter((r) => r.key_id === keyId).reverse(); },
    async listForAdmin(status) { return [...rows.values()].filter((r) => !status || r.status === status).map((r) => ({ ...r, auto_keys: { key_value: KEY.key_value, note: "Ravi" } })); },
    async claimPending(id) { const r = rows.get(id); if (!r || r.status !== "pending") return null; r.status = "approved"; return { ...r }; },
    async unclaim(id) { const r = rows.get(id); if (r && r.status === "approved") r.status = "pending"; },
    async credit(keyId, amount) {
      if (creditThrows) throw new Error("db down");
      if (!creditOk) return { ok: false };
      balance.v += amount;
      return { ok: true, remaining: balance.v, status: "active" };
    },
    async addEvent(keyId, amount, after, note) { events.push({ keyId, amount, after, note }); },
    async rejectPending(id, note) { const r = rows.get(id); if (!r || r.status !== "pending") return false; r.status = "rejected"; r.admin_note = note; return true; },
  };
}

test("quote: dollars x rate + the flat processing charge", () => {
  assert.deepEqual(d.computeQuote(10, CFG), { amountUsd: 10, baseInr: 900, processingInr: 1, amountInr: 901 });
  assert.equal(d.computeQuote(2.5, CFG).amountInr, 226);
  assert.equal(d.computeQuote(1.337, CFG).amountUsd, 1.34);
});

test("config: deposits stay closed until the rate is set; defaults are sane", () => {
  assert.equal(d.getConfig({}).enabled, false);
  const c = d.getConfig({ DEPOSIT_INR_PER_USD: "88.5" });
  assert.equal(c.enabled, true);
  assert.equal(c.processingInr, 1);
  assert.equal(c.minUsd, 1);
  assert.equal(c.maxUsd, 500);
  assert.equal(c.qrUrl, "deposit-qr.png");
  assert.ok(!("env" in d.publicConfig(c)));
});

test("amount and UTR validation", () => {
  assert.throws(() => d.parseAmountUsd("abc", CFG), /amount/i);
  assert.throws(() => d.parseAmountUsd(0, CFG), /amount/i);
  assert.throws(() => d.parseAmountUsd(0.5, CFG), /minimum/i);
  assert.throws(() => d.parseAmountUsd(501, CFG), /maximum/i);
  assert.equal(d.parseAmountUsd("5", CFG), 5);
  assert.equal(d.parseUtr("4012 3456 7890"), "401234567890");
  for (const bad of ["12345", "abcdefghijkl", "1234567890123", "", null, "40123456789O"]) assert.throws(() => d.parseUtr(bad), /12 digits/);
});

test("submit: stores a pending deposit with the server-side price", async () => {
  const store = memoryStore();
  const out = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 10, utr: "401234567890", expectedInr: 901 });
  assert.equal(out.status, "pending");
  assert.equal(out.amountInr, 901);
  const row = [...store.rows.values()][0];
  assert.equal(row.amount_usd, 10);
  assert.equal(row.rate_inr_per_usd, 90);
  assert.equal(row.processing_inr, 1);
  assert.equal(row.utr, "401234567890");
  assert.equal(store.balance.v, 2.5, "balance must NOT change before approval");
});

test("submit: refuses when closed, when the shown price is stale, on duplicate UTR and when too many are pending", async () => {
  await assert.rejects(d.submitDeposit({ store: memoryStore(), cfg: d.getConfig({}), keyRow: KEY, amountUsd: 5, utr: "401234567890" }), (e) => e.code === "closed");

  await assert.rejects(
    d.submitDeposit({ store: memoryStore(), cfg: CFG, keyRow: KEY, amountUsd: 10, utr: "401234567890", expectedInr: 850 }),
    (e) => e.code === "rate_changed" && e.extra.quote.amountInr === 901
  );

  const store = memoryStore();
  await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "111111111111" });
  await assert.rejects(d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "111111111111" }), (e) => e.code === "duplicate_utr");

  await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "222222222222" });
  await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "333333333333" });
  await assert.rejects(d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "444444444444" }), (e) => e.code === "too_many_pending");
});

test("approve: adds the dollars once, records history, and cannot be approved twice", async () => {
  const store = memoryStore();
  const { id } = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 10, utr: "401234567890" });
  const out = await d.approveDeposit({ store, id });
  assert.equal(out.remaining, 12.5);
  assert.equal(store.balance.v, 12.5);
  assert.equal(store.rows.get(id).status, "approved");
  assert.equal(store.events.length, 1);
  assert.match(store.events[0].note, /401234567890/);
  await assert.rejects(d.approveDeposit({ store, id }), (e) => e.code === "not_pending");
  assert.equal(store.balance.v, 12.5, "second click must not add money again");
});

test("approve: if the key can't be credited the deposit goes back to pending (nothing lost)", async () => {
  for (const opts of [{ creditOk: false }, { creditThrows: true }]) {
    const store = memoryStore(opts);
    const { id } = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 10, utr: "401234567890" });
    await assert.rejects(d.approveDeposit({ store, id }), (e) => e.code === "key_unavailable" || e.code === "credit_failed");
    assert.equal(store.rows.get(id).status, "pending");
    assert.equal(store.balance.v, 2.5);
  }
});

test("reject: marks it rejected with a note; approved ones can't be rejected", async () => {
  const store = memoryStore();
  const a = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "111111111111" });
  const b = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "222222222222" });
  await d.rejectDeposit({ store, id: a.id, note: "Payment not received" });
  assert.equal(store.rows.get(a.id).status, "rejected");
  await d.approveDeposit({ store, id: b.id });
  await assert.rejects(d.rejectDeposit({ store, id: b.id }), (e) => e.code === "not_pending");
  await assert.rejects(d.rejectDeposit({ store, id: a.id }), (e) => e.code === "not_pending");
});

test("customer status shows masked UTRs and the reject reason only", async () => {
  const store = memoryStore();
  const a = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "111111111111" });
  await d.rejectDeposit({ store, id: a.id, note: "Amount did not match" });
  const out = await d.depositStatus({ store, keyRow: KEY });
  assert.equal(out.key.remaining, 2.5);
  assert.equal(out.deposits[0].utr, "••••••••1111");
  assert.equal(out.deposits[0].status, "rejected");
  assert.equal(out.deposits[0].note, "Amount did not match");
  assert.ok(!JSON.stringify(out).includes("111111111111"));
});

test("admin list: pending by default, everything with status=all", async () => {
  const store = memoryStore();
  const a = await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 5, utr: "111111111111" });
  await d.submitDeposit({ store, cfg: CFG, keyRow: KEY, amountUsd: 7, utr: "222222222222" });
  await d.approveDeposit({ store, id: a.id });
  assert.equal((await d.listForAdmin({ store })).length, 1);
  const all = await d.listForAdmin({ store, status: "all" });
  assert.equal(all.length, 2);
  assert.equal(all[0].utr.length, 12, "admin sees the full UTR to match it in the bank app");
  assert.equal(all[0].keyValue, "KM-AAAA-BBBB-CCCC");
});
