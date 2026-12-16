(() => {
  const pages = {
    home: document.getElementById("home"),
    shop: document.getElementById("shop")
  };
  const links = [...document.querySelectorAll(".nav a")];

  const show = (name) => {
    const tab = pages[name] ? name : "home";
    Object.entries(pages).forEach(([key, el]) => {
      el.classList.toggle("is-on", key === tab);
    });
    links.forEach((a) => {
      a.classList.toggle("is-on", a.dataset.tab === tab);
    });
    document.body.dataset.tab = tab;
    if (tab === "home") requestAnimationFrame(() => layout(false));
  };

  const fromHash = () => show((location.hash || "#home").slice(1));

  const home = document.getElementById("home");
  const pan = document.getElementById("home-pan");
  const img = pan && pan.querySelector("img");
  if (!home || !pan || !img) return;

  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

  let x = 0;
  let minX = 0;
  let maxX = 0;
  let startX = 0;
  let origin = 0;
  let dragging = false;
  let ready = false;
  let pointerId = null;

  const apply = () => {
    img.style.transform = `translate3d(${x}px, -50%, 0)`;
  };

  const layout = (reset) => {
    const vw = home.clientWidth;
    const vh = home.clientHeight;
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    if (!iw || !ih || !vw || !vh) return;

    const scale = Math.max(vw / iw, vh / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    img.style.width = `${dw}px`;
    img.style.height = `${dh}px`;

    minX = Math.min(0, vw - dw);
    maxX = 0;

    if (reset || !ready) {
      x = 0.85 * (vw - dw);
      ready = true;
    }
    x = clamp(x, minX, maxX);
    apply();
  };

  img.addEventListener("load", () => layout(true));
  if (img.complete) layout(true);
  window.addEventListener("resize", () => layout(false));

  pan.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button !== 0) return;
    if (maxX === minX) return;
    dragging = true;
    pointerId = e.pointerId;
    startX = e.clientX;
    origin = x;
    pan.classList.add("is-dragging");
    pan.setPointerCapture(e.pointerId);
  });

  pan.addEventListener("pointermove", (e) => {
    if (!dragging || e.pointerId !== pointerId) return;
    x = clamp(origin + (e.clientX - startX), minX, maxX);
    apply();
  });

  const endDrag = (e) => {
    if (!dragging || (e && e.pointerId !== pointerId)) return;
    dragging = false;
    pointerId = null;
    pan.classList.remove("is-dragging");
  };

  pan.addEventListener("pointerup", endDrag);
  pan.addEventListener("pointercancel", endDrag);

  window.addEventListener("hashchange", fromHash);
  fromHash();
})();

// --- shop / checkout ---------------------------------------------------------
(() => {
  const API_BASE = "https://sekkosite.vercel.app";

  const qtyEl = document.getElementById("order-qty");
  const regionEl = document.getElementById("order-region");
  const regionLabel = document.getElementById("region-label");
  const buyEl = document.getElementById("buy");
  const noteEl = document.getElementById("order-note");
  if (!qtyEl || !regionEl || !buyEl) return;

  let region = "us_ca"; // default US until IP detection returns

  const note = (text) => {
    noteEl.textContent = text || "";
    noteEl.hidden = !text;
  };

  const setRegion = (key, label) => {
    region = key;
    regionEl.value = key;
    if (regionLabel) regionLabel.textContent = label || key;
  };

  const thanksEl = document.getElementById("thanks");
  const copyEl = document.querySelector(".product .copy");
  if (new URLSearchParams(location.search).has("success")) {
    if (thanksEl && copyEl) {
      copyEl.classList.add("is-thanks");
      thanksEl.hidden = false;
    } else {
      note("thank you — order received. a confirmation email is on its way.");
    }
    // Drop the query so a refresh doesn't keep replaying the message.
    history.replaceState({}, "", `${location.pathname}#shop`);
  }

  const soldOut = () => {
    buyEl.disabled = true;
    qtyEl.disabled = true;
    regionEl.disabled = true;
    if (regionLabel) regionLabel.disabled = true;
    note("sold out");
  };

  fetch(`${API_BASE}/api/stock`)
    .then((r) => r.json())
    .then((d) => {
      if (d.region) setRegion(d.region, (d.label || d.region).toLowerCase());
      if (d.remaining === 0) soldOut();
      else if (typeof d.remaining === "number" && d.remaining > 0 && d.remaining <= 10) {
        note(`${d.remaining} left`);
      }
    })
    .catch(() => {});

  // Click the underlined region → swap it for the select in the same spot.
  if (regionLabel) {
    regionLabel.addEventListener("click", () => {
      regionLabel.hidden = true;
      regionEl.hidden = false;
      regionEl.focus();
      if (typeof regionEl.showPicker === "function") {
        try { regionEl.showPicker(); } catch (_) {}
      }
    });
  }

  const closeRegionPicker = () => {
    const opt = regionEl.selectedOptions[0];
    setRegion(regionEl.value, opt ? opt.textContent : regionEl.value);
    regionEl.hidden = true;
    if (regionLabel) regionLabel.hidden = false;
  };

  regionEl.addEventListener("change", closeRegionPicker);
  regionEl.addEventListener("blur", closeRegionPicker);

  buyEl.addEventListener("click", async () => {
    buyEl.disabled = true;
    buyEl.textContent = "loading…";
    try {
      const payload = { quantity: parseInt(qtyEl.value, 10) };
      if (region) payload.region = region;
      const res = await fetch(`${API_BASE}/api/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (res.ok && data.url) {
        location.href = data.url;
        return;
      }
      if (res.status === 409 && data.remaining === 0) {
        soldOut();
        buyEl.textContent = "buy";
        return;
      }
      note(data.error || "something went wrong — try again.");
    } catch {
      note("something went wrong — try again.");
    }
    buyEl.disabled = false;
    buyEl.textContent = "buy";
  });
})();

