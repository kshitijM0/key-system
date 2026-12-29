// UPI deposits for Auto keys.
//   GET  /api/auto?route=deposit            -> public settings (rate, charge, UPI id, QR file) for the deposit page
//   POST /api/auto?route=deposit            customer: { action: "submit", key, amountUsd, utr, expectedInr }
//                                                     { action: "status", key }
//   GET  /api/auto?route=deposits           ADMIN: list deposits (?status=all, default: pending only)
//   POST /api/auto?route=deposits           ADMIN: { action: "approve" | "reject", id, note }
// Logic lives in depositsCore.js; this file only talks to Express and Supabase.
const { getSupabaseAdmin } = require("../supabase");
const { isAdminRequest } = require("../adminSession");
const { keyFromRequest, failedKeyBrake, KEY_RE, maskKey } = require("./keyStore");
const core = require("./depositsCore");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createStore(db) {
  return {
    async countPending(keyId) {
      const r = await db.from("auto_deposits").select("id", { count: "exact", head: true }).eq("key_id", keyId).eq("status", "pending");
      if (r.error) throw new Error("count failed");
      return r.count || 0;
    },
    async insertDeposit(row) {
      const r = await db.from("auto_deposits").insert(row).select("id").single();
      if (r.error) {
        if (String(r.error.code) === "23505") return { duplicate: true };
        throw new Error("insert failed: " + (r.error.message || r.error.code));
      }
      return { id: r.data.id };
    },
    async listForKey(keyId, limit) {
      const r = await db.from("auto_deposits").select("id, amount_usd, amount_inr, utr, status, admin_note, created_at").eq("key_id", keyId).order("created_at", { ascending: false }).limit(limit);
      if (r.error) throw new Error("list failed");
      return r.data || [];
    },
    async listForAdmin(status, limit) {
      let q = db.from("auto_deposits").select("*, auto_keys(key_value, note)").order("created_at", { ascending: false }).limit(limit);
      if (status) q = q.eq("status", status);
      const r = await q;
      if (r.error) throw new Error("list failed: " + (r.error.message || r.error.code));
      return r.data || [];
    },
    async claimPending(id) {
      const r = await db.from("auto_deposits").update({ status: "approved", reviewed_at: new Date().toISOString() }).eq("id", id).eq("status", "pending").select("*");
      if (r.error) throw new Error("claim failed");
      return r.data && r.data[0] ? r.data[0] : null;
    },
    async unclaim(id) {
      await db.from("auto_deposits").update({ status: "pending", reviewed_at: null }).eq("id", id).eq("status", "approved");
    },
    async credit(keyId, amount) {
      const r = await db.rpc("auto_key_credit", { p_key_id: keyId, p_amount: amount, p_is_topup: true });
      if (r.error) throw new Error("credit failed");
      const row = Array.isArray(r.data) ? r.data[0] : r.data;
      return row ? { ok: !!row.ok, remaining: row.remaining, status: row.new_status } : { ok: false };
    },
    async addEvent(keyId, amount, balanceAfter, note) {
      await db.from("auto_key_events").insert({ key_id: keyId, type: "topup", amount, balance_after: balanceAfter, note });
    },
    async rejectPending(id, note) {
      const r = await db.from("auto_deposits").update({ status: "rejected", admin_note: note, reviewed_at: new Date().toISOString() }).eq("id", id).eq("status", "pending").select("id");
      if (r.error) throw new Error("reject failed");
      return !!(r.data && r.data.length);
    },
  };
}

function sendError(res, err, label) {
  if (err instanceof core.DepositError) {
    return res.status(err.status).json({ success: false, code: err.code, error: err.message, ...err.extra });
  }
  console.error(`[deposit:${label}]`, err);
  return res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
}

// A deposit is allowed for active AND used-up keys (topping up a used-up key is the whole point),
// but not for deactivated ones.
async function lookupKey(req, res, db) {
  const keyValue = keyFromRequest(req);
  const reject = async (status, code, error) => {
    if (code === "invalid" && (await failedKeyBrake(req))) {
      res.status(429).json({ success: false, code: "rate_limited", error: "Too many wrong keys. Try again in a minute." });
    } else {
      res.status(status).json({ success: false, code, error });
    }
    return null;
  };
  if (!KEY_RE.test(keyValue)) return reject(401, "invalid", "That key isn't valid.");
  const { data: row, error } = await db.from("auto_keys").select("id, key_value, remaining_usd, status").eq("key_value", keyValue).maybeSingle();
  if (error) {
    res.status(500).json({ success: false, error: "Could not check the key. Please try again." });
    return null;
  }
  if (!row) return reject(401, "invalid", "That key isn't valid.");
  if (row.status === "revoked") return reject(403, "revoked", "This key has been deactivated.");
  return row;
}

// Soft per-IP limit (only when Upstash is configured, like the rest of the site).
async function tooManyRequests(req) {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return false;
  try {
    const { getLimiters, getClientIp } = require("../ratelimit");
    const { success } = await getLimiters().general.limit(getClientIp(req));
    return !success;
  } catch {
    return false;
  }
}

// ---------- customer ----------
async function depositRoute(req, res) {
  const cfg = core.getConfig();

  if (req.method === "GET") return res.status(200).json({ success: true, config: core.publicConfig(cfg) });
  if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method not allowed." });

  try {
    if (await tooManyRequests(req)) return res.status(429).json({ success: false, error: "Too many attempts. Try again in a minute." });

    const db = getSupabaseAdmin();
    const keyRow = await lookupKey(req, res, db);
    if (!keyRow) return;

    const store = createStore(db);
    const body = req.body || {};

    if (body.action === "status") {
      const out = await core.depositStatus({ store, keyRow });
      return res.status(200).json({ success: true, key: { masked: maskKey(keyRow.key_value), remaining: out.key.remaining, status: keyRow.status }, deposits: out.deposits });
    }

    if (body.action === "submit") {
      const out = await core.submitDeposit({ store, cfg, keyRow, amountUsd: body.amountUsd, utr: body.utr, expectedInr: body.expectedInr });
      return res.status(200).json({ success: true, deposit: out });
    }

    return res.status(400).json({ success: false, error: "Unknown action." });
  } catch (err) {
    return sendError(res, err, "customer");
  }
}

// ---------- admin ----------
async function depositsAdminRoute(req, res) {
  if (!isAdminRequest(req)) return res.status(401).json({ success: false, error: "Unauthorized." });

  try {
    const store = createStore(getSupabaseAdmin());

    if (req.method === "GET") {
      const deposits = await core.listForAdmin({ store, status: req.query && req.query.status });
      return res.status(200).json({ success: true, deposits });
    }
    if (req.method !== "POST") return res.status(405).json({ success: false, error: "Method not allowed." });

    const body = req.body || {};
    if (!UUID_RE.test(String(body.id || ""))) return res.status(400).json({ success: false, error: "Missing or invalid id." });

    if (body.action === "approve") {
      const out = await core.approveDeposit({ store, id: body.id });
      return res.status(200).json({ success: true, remaining: out.remaining, status: out.status });
    }
    if (body.action === "reject") {
      await core.rejectDeposit({ store, id: body.id, note: body.note });
      return res.status(200).json({ success: true });
    }
    return res.status(400).json({ success: false, error: "Unknown action." });
  } catch (err) {
    return sendError(res, err, "admin");
  }
}

module.exports = { depositRoute, depositsAdminRoute, createStore };
