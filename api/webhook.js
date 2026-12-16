// POST /api/webhook — Stripe events.
// Releases reserved stock when a checkout is abandoned or fails.
// Paid checkouts keep their reservation (that's the sale).

const crypto = require("crypto");
const { releaseStock } = require("./_lib.js");

// Need the raw body for signature verification.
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

async function setReleasedFlag(sessionId) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error("Redis not configured");
  // SET key 1 EX 30days NX — returns "OK" only the first time
  const path = [
    "SET",
    `sektape:released:${sessionId}`,
    "1",
    "EX",
    "2592000",
    "NX"
  ]
    .map(encodeURIComponent)
    .join("/");
  const res = await fetch(`${url}/${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  return data.result === "OK";
}

async function releaseOnce(session) {
  const meta = (session && session.metadata) || {};
  if (meta.product !== "sektape" || meta.stock_reserved !== "1") return;
  const qty = parseInt(meta.cd_qty || "0", 10);
  if (qty < 1) return;
  if (!(await setReleasedFlag(session.id))) return; // already released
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
    const session = event.data && event.data.object;

    if (
      event.type === "checkout.session.expired" ||
      event.type === "checkout.session.async_payment_failed"
    ) {
      await releaseOnce(session);
    }

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Webhook error" });
  }
};
