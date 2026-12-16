// POST /api/checkout  { region?, quantity }
// Opens Stripe Checkout without holding stock. Stock is claimed only when
// payment authorizes (see webhook) — if none left, the charge is canceled.

const {
  SITE_URL,
  UNIT_PRICE,
  CURRENCY,
  MAX_PER_ORDER,
  REGIONS,
  regionFromCountry,
  stripe,
  remainingStock,
  cors
} = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    const regionKey =
      (body.region && REGIONS[body.region] && body.region) ||
      regionFromCountry(req.headers["x-vercel-ip-country"]) ||
      "row";
    const region = REGIONS[regionKey];
    const quantity = parseInt(body.quantity, 10);

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_PER_ORDER) {
      return res.status(400).json({ error: "Invalid quantity" });
    }

    // Soft check only — final enforcement is at capture time in the webhook.
    let remaining = null;
    try {
      remaining = await remainingStock();
    } catch (err) {
      console.error(err);
    }
    if (remaining === 0) {
      return res.status(409).json({ error: "Sold out", remaining: 0 });
    }
    if (typeof remaining === "number" && quantity > remaining) {
      return res.status(409).json({
        error: `Only ${remaining} left`,
        remaining
      });
    }

    const extraShipping = (quantity - 1) * region.extra;
    const shippingOption = (name, base) => ({
      shipping_rate_data: {
        display_name: name,
        type: "fixed_amount",
        fixed_amount: { amount: base + extraShipping, currency: CURRENCY }
      }
    });

    const session = await stripe("POST", "/checkout/sessions", {
      mode: "payment",
      line_items: [
        {
          quantity,
          price_data: {
            currency: CURRENCY,
            unit_amount: UNIT_PRICE,
            product_data: {
              name: "sektape — physical CD",
              images: ["https://sekkosite.vercel.app/cd-front.png"]
            }
          }
        }
      ],
      shipping_options: [
        shippingOption("Tracked shipping", region.tracked),
        shippingOption("Untracked shipping", region.untracked)
      ],
      shipping_address_collection: { allowed_countries: region.countries },
      metadata: {
        product: "sektape",
        cd_qty: String(quantity)
      },
      payment_intent_data: {
        // Authorize now, capture only if stock is still available (webhook).
        capture_method: "manual",
        metadata: {
          product: "sektape",
          cd_qty: String(quantity)
        }
      },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${SITE_URL}/?success=1#shop`,
      cancel_url: `${SITE_URL}/#shop`
    });

    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error(err);
    return res.status(err.status || 500).json({ error: err.message || "Server error" });
  }
};
