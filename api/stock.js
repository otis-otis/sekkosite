// GET /api/stock -> { remaining, region, country, label }
// Used by the site to show a sold-out state and auto-detect the buyer's region.

const { TOTAL_STOCK, REGIONS, regionFromCountry, unitsSold, cors } = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;

  const country = (req.headers["x-vercel-ip-country"] || "").toUpperCase() || null;
  const region = regionFromCountry(country) || "row";

  res.setHeader("Cache-Control", "private, no-store");

  // Region detection never needs Stripe — always return it, even if inventory fails.
  let remaining = null;
  try {
    const sold = await unitsSold();
    remaining = Math.max(0, TOTAL_STOCK - sold);
  } catch (err) {
    console.error(err);
  }

  return res.status(200).json({
    remaining,
    region,
    label: REGIONS[region].label,
    country
  });
};
