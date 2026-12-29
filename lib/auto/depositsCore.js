"use strict";

// UPI deposits for Auto keys: pure logic (no Express, no database), so it can be tested.
//
// Flow: the customer pays by UPI, then submits the dollar amount + the 12-digit UTR.
// The deposit is "pending". The owner checks the UTR + amount in their own UPI app / bank and presses
// Approve in Auto Admin -> only then are the dollars added to the key.
// (A website cannot check a bank transfer by itself, so the money is never added automatically.)

const MAX_PENDING_PER_KEY = 3;
const UTR_RE = /^\d{12}$/;

class DepositError extends Error {
  constructor(code, status, message, extra) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra || {};
  }
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Settings come from environment variables. Deposits stay closed until DEPOSIT_INR_PER_USD is set.
function getConfig(env = process.env) {
  const rate = num(env.DEPOSIT_INR_PER_USD, 0);
  const cfg = {
    enabled: rate > 0,
    ratePerUsd: rate,
    processingInr: Math.max(0, round2(num(env.DEPOSIT_PROCESSING_INR, 1))),
    minUsd: Math.max(0.01, round2(num(env.DEPOSIT_MIN_USD, 1))),
    maxUsd: Math.max(1, round2(num(env.DEPOSIT_MAX_USD, 500))),
    upiId: String(env.UPI_ID || "").trim(),
    upiName: String(env.UPI_NAME || "The KM").trim(),
    qrUrl: String(env.DEPOSIT_QR_URL || "deposit-qr.png").trim(),
  };
  return cfg;
}

function publicConfig(cfg) {
  return {
    enabled: cfg.enabled,
    ratePerUsd: cfg.ratePerUsd,
    processingInr: cfg.processingInr,
    minUsd: cfg.minUsd,
    maxUsd: cfg.maxUsd,
    upiId: cfg.upiId,
    upiName: cfg.upiName,
    qrUrl: cfg.qrUrl,
  };
}

// rupees to pay = dollars x rate (+ flat processing charge)
function computeQuote(usd, cfg) {
  const amountUsd = round2(usd);
  const base = round2(amountUsd * cfg.ratePerUsd);
  return { amountUsd, baseInr: base, processingInr: cfg.processingInr, amountInr: round2(base + cfg.processingInr) };
}

function parseAmountUsd(value, cfg) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new DepositError("bad_amount", 400, "Enter the amount in dollars, for example 5.");
  const usd = round2(n);
  if (usd < cfg.minUsd) throw new DepositError("bad_amount", 400, `The minimum deposit is $${cfg.minUsd}.`);
  if (usd > cfg.maxUsd) throw new DepositError("bad_amount", 400, `The maximum deposit is $${cfg.maxUsd}.`);
  return usd;
}

function parseUtr(value) {
  const utr = String(value || "").replace(/\s+/g, "");
  if (!UTR_RE.test(utr)) {
    throw new DepositError("bad_utr", 400, "The UTR must be exactly 12 digits. You can find it in your UPI app under the payment details (UTR / UPI Ref No.).");
  }
  return utr;
}

const maskUtr = (utr) => `••••••••${String(utr).slice(-4)}`;

async function submitDeposit({ store, cfg, keyRow, amountUsd, utr, expectedInr }) {
  if (!cfg.enabled) throw new DepositError("closed", 503, "Deposits are not open yet. Please try again later.");

  const usd = parseAmountUsd(amountUsd, cfg);
  const cleanUtr = parseUtr(utr);
  const quote = computeQuote(usd, cfg);

  // The customer must pay the amount shown on screen. If the rate changed meanwhile, ask them to refresh.
  if (expectedInr !== undefined && expectedInr !== null && Math.abs(Number(expectedInr) - quote.amountInr) > 0.01) {
    throw new DepositError("rate_changed", 409, "The rate changed while you were paying. Please refresh the page and check the new amount.", { quote });
  }

  const pending = await store.countPending(keyRow.id);
  if (pending >= MAX_PENDING_PER_KEY) {
    throw new DepositError("too_many_pending", 429, `You already have ${MAX_PENDING_PER_KEY} deposits waiting for review. Please wait until they are approved.`);
  }

  const result = await store.insertDeposit({
    key_id: keyRow.id,
    amount_usd: quote.amountUsd,
    rate_inr_per_usd: cfg.ratePerUsd,
    processing_inr: quote.processingInr,
    amount_inr: quote.amountInr,
    utr: cleanUtr,
    status: "pending",
  });
  if (result.duplicate) throw new DepositError("duplicate_utr", 409, "This UTR has already been submitted.");
  return { id: result.id, amountUsd: quote.amountUsd, amountInr: quote.amountInr, status: "pending" };
}

async function depositStatus({ store, keyRow }) {
  const rows = await store.listForKey(keyRow.id, 10);
  return {
    key: { remaining: Number(keyRow.remaining_usd) },
    deposits: rows.map((d) => ({
      id: d.id,
      amountUsd: Number(d.amount_usd),
      amountInr: Number(d.amount_inr),
      utr: maskUtr(d.utr),
      status: d.status,
      note: d.status === "rejected" ? d.admin_note || null : null,
      createdAt: d.created_at,
    })),
  };
}

async function listForAdmin({ store, status }) {
  const rows = await store.listForAdmin(status === "all" ? null : "pending", 200);
  return rows.map((d) => ({
    id: d.id,
    keyValue: d.auto_keys ? d.auto_keys.key_value : "(deleted key)",
    keyNote: d.auto_keys ? d.auto_keys.note : null,
    amountUsd: Number(d.amount_usd),
    amountInr: Number(d.amount_inr),
    rate: Number(d.rate_inr_per_usd),
    utr: d.utr,
    status: d.status,
    adminNote: d.admin_note,
    createdAt: d.created_at,
    reviewedAt: d.reviewed_at,
  }));
}

// Approve = mark as approved first (only one admin click can win), then add the dollars to the key.
// If adding fails, the deposit goes back to "pending" so nothing is lost and it can be retried.
async function approveDeposit({ store, id }) {
  const d = await store.claimPending(id);
  if (!d) throw new DepositError("not_pending", 409, "This deposit was already approved or rejected.");

  let credit;
  try {
    credit = await store.credit(d.key_id, Number(d.amount_usd));
  } catch (err) {
    await store.unclaim(id);
    throw new DepositError("credit_failed", 500, "Could not add the balance. The deposit is still pending; try again.");
  }
  if (!credit || !credit.ok) {
    await store.unclaim(id);
    throw new DepositError("key_unavailable", 409, "That key is deactivated, so the balance was not added. Create a new key for the customer instead.");
  }
  try {
    await store.addEvent(d.key_id, Number(d.amount_usd), credit.remaining, `UPI deposit, UTR ${d.utr}`);
  } catch {
    /* the history line is optional; the balance is already added */
  }
  return { remaining: Number(credit.remaining), status: credit.status, deposit: d };
}

async function rejectDeposit({ store, id, note }) {
  const ok = await store.rejectPending(id, String(note || "").slice(0, 200) || null);
  if (!ok) throw new DepositError("not_pending", 409, "This deposit was already approved or rejected.");
  return { ok: true };
}

module.exports = {
  MAX_PENDING_PER_KEY,
  DepositError,
  getConfig,
  publicConfig,
  computeQuote,
  parseAmountUsd,
  parseUtr,
  maskUtr,
  submitDeposit,
  depositStatus,
  listForAdmin,
  approveDeposit,
  rejectDeposit,
};
