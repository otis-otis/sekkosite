// POST /api/checkout  { region: "eu" | "uk_ch" | "us_ca" | "row", quantity: 1-10 }
// Creates a Stripe Checkout Session with region-correct shipping and returns { url }.

const {
  SITE_URL,
  TOTAL_STOCK,
  UNIT_PRICE,
  CURRENCY,
  MAX_PER_ORDER,
  REGIONS,
  regionFromCountry,
  stripe,
  unitsSold,
  cors
} = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body || {};
    // Prefer an explicit region (buyer override); otherwise use the IP country.
    const regionKey =
      (body.region && REGIONS[body.region] && body.region) ||
      regionFromCountry(req.headers["x-vercel-ip-country"]) ||
      "row";
    const region = REGIONS[regionKey];
    const quantity = parseInt(body.quantity, 10);

    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_PER_ORDER) {
      return res.status(400).json({ error: "Invalid quantity" });
    }

    // Enforce the 50-unit cap before creating the session.
    const sold = await unitsSold();
    const remaining = TOTAL_STOCK - sold;
    if (remaining <= 0) {
      return res.status(409).json({ error: "Sold out", remaining: 0 });
    }
    if (quantity > remaining) {
      return res.status(409).json({ error: `Only ${remaining} left`, remaining });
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
              images: [`${SITE_URL}/cd.png`]
            }
          }
        }
      ],
      // Tracked first so it's the default.
      shipping_options: [
        shippingOption("Tracked shipping", region.tracked),
        shippingOption("Untracked shipping", region.untracked)
      ],
      shipping_address_collection: { allowed_countries: region.countries },
      metadata: { cd_qty: String(quantity) },
      // Abandoned checkouts release their stock after 30 minutes.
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
