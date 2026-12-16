// GET /api/stock -> { remaining, region, country, label }
// Region from IP (instant). Remaining from the Redis counter (also fast).

const {
  REGIONS,
  regionFromCountry,
  remainingStock,
  cors
} = require("./_lib.js");

module.exports = async (req, res) => {
  if (cors(req, res)) return;

  const country = (req.headers["x-vercel-ip-country"] || "").toUpperCase() || null;
  const region = regionFromCountry(country) || "row";

  let remaining = null;
  try {
    remaining = await remainingStock();
  } catch (err) {
    console.error(err);
  }

  res.setHeader("Cache-Control", "private, no-store");
  return res.status(200).json({
    remaining,
    region,
    label: REGIONS[region].label,
    country
  });
};
