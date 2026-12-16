// POST /api/sync-stock { token, reset?: true, remaining?: number }
// Admin helper: update webhook events + optionally set remaining stock.
// Requires SETUP_TOKEN.

const { stripe, cors } = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const token = process.env.SETUP_TOKEN;
  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
  if (!token || body.token !== token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const hooks = await stripe("GET", "/webhook_endpoints?limit=20");
    let updated = 0;
    for (const hook of hooks.data || []) {
      if (!(hook.url && hook.url.includes("/api/webhook"))) continue;
      await stripe("POST", `/webhook_endpoints/${hook.id}`, {
        enabled_events: [
          "checkout.session.completed",
          "charge.refunded"
        ]
      });
      updated += 1;
    }

    let remaining = null;
    if (typeof body.remaining === "number") {
      const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
      const kvToken = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
      const claimed = Math.max(0, 50 - body.remaining);
      await fetch(
        `${url}/SET/${encodeURIComponent("sektape:claimed")}/${encodeURIComponent(String(claimed))}`,
        { headers: { Authorization: `Bearer ${kvToken}` } }
      );
      remaining = body.remaining;
    }

    return res.status(200).json({ updated, remaining });
  } catch (err) {
    console.error(err);
    return res.status(err.status || 500).json({ error: err.message || "Sync failed" });
  }
};
