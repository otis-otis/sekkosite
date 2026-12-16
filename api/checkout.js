// POST /api/checkout  { region?, quantity }
// Atomically reserves stock, then creates a Stripe Checkout Session.

const {
  SITE_URL,
  UNIT_PRICE,
  CURRENCY,
  MAX_PER_ORDER,
  REGIONS,
  regionFromCountry,
  stripe,
  reserveStock,
  releaseStock,
  cors
} = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  let reservedQty = 0;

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

    // Atomic reserve — two buyers cannot both take the last copy.
    const reserved = await reserveStock(quantity);
    if (!reserved.ok) {
      return res.status(409).json({
        error: reserved.remaining === 0 ? "Sold out" : `Only ${reserved.remaining} left`,
        remaining: reserved.remaining
      });
    }
    reservedQty = quantity;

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
        cd_qty: String(quantity),
        stock_reserved: "1"
      },
      // So refunds can release stock without looking up the session.
      payment_intent_data: {
        metadata: {
          product: "sektape",
          cd_qty: String(quantity),
          stock_reserved: "1"
        }
      },
      // Stripe requires at least 30 minutes.
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${SITE_URL}/?success=1#shop`,
      cancel_url: `${SITE_URL}/#shop`
    });

    reservedQty = 0; // session owns the reservation now; webhook releases on expire
    return res.status(200).json({ url: session.url });
  } catch (err) {
    console.error(err);
    if (reservedQty > 0) {
      try { await releaseStock(reservedQty); } catch (e) { console.error(e); }
    }
    return res.status(err.status || 500).json({ error: err.message || "Server error" });
  }
};
