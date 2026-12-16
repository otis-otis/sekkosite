// POST /api/webhook — Stripe events.
// On checkout complete: claim stock, then capture — or cancel if sold out.
// On refund: put stock back.

const crypto = require("crypto");
const { stripe, reserveStock, releaseStock } = require("./_lib.js");

module.exports.config = { api: { bodyParser: false } };

function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  if (typeof req.body === "string") return Promise.resolve(Buffer.from(req.body));
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function verifySignature(rawBody, header, secret) {
  if (!header || !secret) return false;
  const items = {};
  for (const part of header.split(",")) {
    const [k, ...rest] = part.split("=");
    const v = rest.join("=");
    if (!items[k]) items[k] = [];
    items[k].push(v);
  }
  const t = items.t && items.t[0];
  const v1s = items.v1 || [];
  if (!t || v1s.length === 0) return false;

  const age = Math.abs(Math.floor(Date.now() / 1000) - parseInt(t, 10));
  if (age > 300) return false;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${t}.${rawBody}`, "utf8")
    .digest("hex");

  return v1s.some((sig) => {
    try {
      return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
    } catch {
      return false;
    }
  });
}

async function redisFlag(key, nx) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Redis not configured");
  const args = nx
    ? ["SET", key, "1", "EX", "2592000", "NX"]
    : ["SET", key, "1", "EX", "2592000"];
  const path = args.map(encodeURIComponent).join("/");
  const res = await fetch(`${url}/${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  return data.result === "OK";
}

async function handleCompleted(session) {
  const meta = session.metadata || {};
  if (meta.product !== "sektape") return;

  const qty = parseInt(meta.cd_qty || "0", 10);
  if (qty < 1) return;

  // Idempotent — Stripe may retry webhooks.
  if (!(await redisFlag(`sektape:processed:${session.id}`, true))) return;

  const piId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent && session.payment_intent.id;

  if (!piId) return;

  const claim = await reserveStock(qty);
  if (!claim.ok) {
    // Sold out between checkout open and pay — void the authorization.
    await stripe("POST", `/payment_intents/${piId}/cancel`);
    await redisFlag(`sektape:denied:${session.id}`, false);
    return;
  }

  try {
    await stripe("POST", `/payment_intents/${piId}/capture`);
    await redisFlag(`sektape:sold:${session.id}`, false);
  } catch (err) {
    // Capture failed — put stock back and cancel if still open.
    await releaseStock(qty);
    try {
      await stripe("POST", `/payment_intents/${piId}/cancel`);
    } catch (_) {}
    throw err;
  }
}

async function handleRefund(charge) {
  const meta = charge.metadata || {};
  if (meta.product !== "sektape") return;
  const fully =
    charge.amount != null && (charge.amount_refunded || 0) >= charge.amount;
  if (!fully) return;

  const qty = parseInt(meta.cd_qty || "0", 10);
  if (qty < 1) return;

  const id = charge.payment_intent || charge.id;
  if (!(await redisFlag(`sektape:released:${id}`, true))) return;
  await releaseStock(qty);
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const rawBuf = await readRawBody(req);
    const rawBody = rawBuf.toString("utf8");
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    const sig = req.headers["stripe-signature"];

    if (!verifySignature(rawBody, sig, secret)) {
      return res.status(400).json({ error: "Invalid signature" });
    }

    const event = JSON.parse(rawBody);
    const obj = event.data && event.data.object;

    if (event.type === "checkout.session.completed") {
      await handleCompleted(obj);
    }

    if (event.type === "charge.refunded") {
      await handleRefund(obj);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Webhook error" });
  }
};
