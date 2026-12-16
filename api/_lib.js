// Shared config + helpers for the Stripe checkout functions.
// Zero npm deps: Stripe + Upstash Redis via fetch.

const STRIPE_API = "https://api.stripe.com/v1";
const SITE_URL = "https://www.prosekko.com";

const TOTAL_STOCK = 50;
// CDs already sold via the old Payment Link (outside this counter).
const SOLD_OFFSET = parseInt(process.env.SOLD_OFFSET || "0", 10);

const UNIT_PRICE = 1500; // $15.00 per CD, in cents
const CURRENCY = "usd";
const MAX_PER_ORDER = 10;

const CLAIMED_KEY = "sektape:claimed";

const EU = [
  "AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IE",
  "IT","LV","LT","LU","MT","NL","PL","PT","RO","SK","SI","ES","SE"
];

const ROW = [
  "AD","AE","AF","AG","AI","AL","AM","AO","AR","AU","AW","AX","AZ","BA",
  "BB","BD","BF","BH","BI","BJ","BL","BM","BN","BO","BQ","BR","BS","BT",
  "BW","BY","BZ","CD","CF","CG","CI","CK","CL","CM","CN","CO","CR","CV",
  "CW","DJ","DM","DO","DZ","EC","EG","ER","ET","FJ","FK","FO","GA","GD",
  "GE","GF","GG","GH","GI","GL","GM","GN","GP","GQ","GT","GW","GY","HK",
  "HN","HT","ID","IL","IM","IN","IQ","IS","JE","JM","JO","JP","KE","KG",
  "KH","KI","KM","KN","KR","KW","KY","KZ","LA","LB","LC","LI","LK","LR",
  "LS","LY","MA","MC","MD","ME","MF","MG","MK","ML","MM","MN","MO","MQ",
  "MR","MS","MU","MV","MW","MX","MY","MZ","NA","NC","NE","NG","NI","NO",
  "NP","NR","NU","NZ","OM","PA","PE","PF","PG","PH","PK","PM","PS","PY",
  "QA","RE","RS","RU","RW","SA","SB","SC","SG","SH","SJ","SL","SM","SN",
  "SO","SR","SS","ST","SV","SX","SZ","TC","TD","TG","TH","TJ","TL","TM",
  "TN","TO","TR","TT","TV","TW","TZ","UA","UG","UY","UZ","VA","VC","VE",
  "VG","VN","VU","WF","WS","XK","YE","YT","ZA","ZM","ZW"
];

// Amounts in USD cents (converted from EUR at ~1.076, rounded to $0.50).
const REGIONS = {
  eu:    { label: "EU",               untracked: 650,  tracked: 850,  extra: 100, countries: EU },
  uk_ch: { label: "UK / Switzerland", untracked: 750,  tracked: 950,  extra: 100, countries: ["GB", "CH"] },
  us_ca: { label: "USA / Canada",     untracked: 1100, tracked: 1400, extra: 250, countries: ["US", "CA"] },
  row:   { label: "somewhere else",   untracked: 1200, tracked: 1500, extra: 250, countries: ROW }
};

function regionFromCountry(country) {
  if (!country) return null;
  const c = country.toUpperCase();
  if (EU.includes(c)) return "eu";
  if (c === "GB" || c === "CH") return "uk_ch";
  if (c === "US" || c === "CA") return "us_ca";
  return "row";
}

// --- Stripe API via fetch ---------------------------------------------------

function formEncode(params, prefix, out = []) {
  for (const [key, value] of Object.entries(params)) {
    const name = prefix ? `${prefix}[${key}]` : key;
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) {
      value.forEach((v, i) => {
        if (typeof v === "object") formEncode(v, `${name}[${i}]`, out);
        else out.push(`${name}[${i}]=${encodeURIComponent(v)}`);
      });
    } else if (typeof value === "object") {
      formEncode(value, name, out);
    } else {
      out.push(`${name}=${encodeURIComponent(value)}`);
    }
  }
  return out.join("&");
}

async function stripe(method, path, params) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  const res = await fetch(`${STRIPE_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: method === "GET" ? undefined : formEncode(params || {})
  });
  const data = await res.json();
  if (!res.ok) {
    const msg = (data.error && data.error.message) || "Stripe error";
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function stripeGet(path, query) {
  const qs = query ? `?${formEncode(query)}` : "";
  return stripe("GET", `${path}${qs}`);
}

// --- Upstash Redis (atomic stock counter) -----------------------------------

function kvConfig() {
  const url =
    process.env.KV_REST_API_URL ||
    process.env.UPSTASH_REDIS_REST_URL;
  const token =
    process.env.KV_REST_API_TOKEN ||
    process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("Upstash Redis is not configured (KV_REST_API_URL / TOKEN)");
  }
  return { url, token };
}

async function kvCommand(args) {
  const { url, token } = kvConfig();
  const res = await fetch(`${url}/${args.map(encodeURIComponent).join("/")}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

async function claimedCount() {
  const raw = await kvCommand(["GET", CLAIMED_KEY]);
  if (raw === null || raw === undefined) {
    // First run: seed with any pre-system sales so the counter starts correct.
    await kvCommand(["SET", CLAIMED_KEY, String(SOLD_OFFSET), "NX"]);
    const again = await kvCommand(["GET", CLAIMED_KEY]);
    return parseInt(again || "0", 10);
  }
  return parseInt(raw, 10) || 0;
}

async function remainingStock() {
  return Math.max(0, TOTAL_STOCK - (await claimedCount()));
}

// Atomically reserve `qty` units. Returns { ok, remaining }.
// Concurrent callers cannot both take the last copy.
async function reserveStock(qty) {
  await claimedCount(); // seed SOLD_OFFSET on first use
  const next = parseInt(await kvCommand(["INCRBY", CLAIMED_KEY, String(qty)]), 10);
  if (next > TOTAL_STOCK) {
    await kvCommand(["INCRBY", CLAIMED_KEY, String(-qty)]);
    const claimed = Math.min(next - qty, TOTAL_STOCK);
    return { ok: false, remaining: Math.max(0, TOTAL_STOCK - claimed) };
  }
  return { ok: true, remaining: TOTAL_STOCK - next };
}

async function releaseStock(qty) {
  if (!qty || qty < 1) return;
  // Floor at SOLD_OFFSET so we never undo pre-system sales.
  const next = parseInt(await kvCommand(["INCRBY", CLAIMED_KEY, String(-qty)]), 10);
  if (next < SOLD_OFFSET) {
    await kvCommand(["SET", CLAIMED_KEY, String(SOLD_OFFSET)]);
  }
}

// --- HTTP helpers -----------------------------------------------------------

const ALLOWED_ORIGINS = [
  "https://www.prosekko.com",
  "https://prosekko.com",
  "http://localhost:8000",
  "http://127.0.0.1:8000"
];

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && (ALLOWED_ORIGINS.includes(origin) || origin.endsWith(".vercel.app"))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return true;
  }
  return false;
}

module.exports = {
  SITE_URL,
  TOTAL_STOCK,
  UNIT_PRICE,
  CURRENCY,
  MAX_PER_ORDER,
  REGIONS,
  regionFromCountry,
  stripe,
  stripeGet,
  remainingStock,
  reserveStock,
  releaseStock,
  cors
};
