const puppeteer = require("puppeteer");
const { Pool } = require("pg");

// ── Config ──────────────────────────────────────────────────────────────
const DATABASE_URL =
  "postgresql://postgres:hETSiYHaCkcKIymKwfwVDPodtHuwLwTl@shortline.proxy.rlwy.net:27792/railway";

const TARGET_URL =
  "https://www.zara.com/es/en/man-all-products-l7465.html?v1=2443335";

// MacBook Pro 14" logical resolution
const VIEWPORT_WIDTH = 1512;
const VIEWPORT_HEIGHT = 982;

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── DB helpers ──────────────────────────────────────────────────────────
async function createTable() {
  const sql = `
    CREATE TABLE IF NOT EXISTS items (
      id SERIAL PRIMARY KEY,
      product_id VARCHAR(50),
      name VARCHAR(500) NOT NULL,
      price DECIMAL(10, 2),
      currency VARCHAR(10) DEFAULT 'EUR',
      color VARCHAR(100),
      url TEXT,
      image_url TEXT,
      scraped_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(product_id, color)
    );
  `;
  await pool.query(sql);
  console.log("✅ Table 'items' ready");
}

async function insertItem(item) {
  const sql = `
    INSERT INTO items (product_id, name, price, currency, color, url, image_url)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (product_id, color) DO UPDATE SET
      name  = EXCLUDED.name,
      price = EXCLUDED.price,
      url   = EXCLUDED.url,
      image_url = EXCLUDED.image_url,
      scraped_at = NOW()
    RETURNING id;
  `;
  const values = [
    item.productId,
    item.name,
    item.price,
    item.currency,
    item.color,
    item.url,
    item.imageUrl,
  ];
  const res = await pool.query(sql, values);
  return res.rows[0].id;
}

// ── Extract data from a single card handle ──────────────────────────────
async function extractCard(handle) {
  return handle.evaluate((card) => {
    const productId = card.getAttribute("data-productid") || "";

    const nameEl = card.querySelector(".product-grid-product-info__name h3");
    const name = nameEl ? nameEl.textContent.trim() : "";

    const priceEl = card.querySelector(".money-amount__main");
    let price = null;
    let currency = "EUR";
    if (priceEl) {
      const raw = priceEl.textContent.trim();
      const match = raw.match(/([\d.,]+)\s*(\w+)?/);
      if (match) {
        price = parseFloat(match[1].replace(",", "."));
        currency = match[2] || "EUR";
      }
    }

    const linkEl = card.querySelector("a.product-link");
    const url = linkEl ? linkEl.href : "";

    const imgEl = card.querySelector("img.media-image__image");
    let imageUrl = "";
    if (imgEl) {
      imageUrl = imgEl.src || imgEl.getAttribute("data-src") || "";
      if (imageUrl.includes("transparent-background")) imageUrl = "";
    }

    const bubbles = card.querySelectorAll(
      ".product-grid-product-info-colors-bubble"
    );
    const colors = [];
    bubbles.forEach((b) => {
      const label = b.getAttribute("aria-label");
      if (label) colors.push(label);
    });

    return { productId, name, price, currency, url, imageUrl, colors };
  });
}

// ── Main ────────────────────────────────────────────────────────────────
(async () => {
  try {
    await createTable();

    console.log("🚀 Launching browser (headful)…");
    const browser = await puppeteer.launch({
      headless: false,
      defaultViewport: null,
      args: [
        `--window-size=${VIEWPORT_WIDTH},${VIEWPORT_HEIGHT}`,
        "--disable-dev-shm-usage",
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT });
    await page.setUserAgent(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
    );

    console.log("📡 Navigating to Zara…");
    await page.goto(TARGET_URL, {
      waitUntil: "domcontentloaded",
      timeout: 90000,
    });
    await sleep(3000);

    // ── Dismiss popups ──────────────────────────────────────────────────
    // Cookies
    try {
      const cookieBtn = await page.waitForSelector(
        "#onetrust-accept-btn-handler",
        { timeout: 5000 }
      );
      if (cookieBtn) {
        await cookieBtn.click();
        console.log("🍪 Accepted cookies");
        await sleep(500);
      }
    } catch {}

    // Geolocation — "Yes, continue on Spain"
    try {
      const geoBtn = await page.waitForSelector(
        'button[data-qa-action="stay-in-store"]',
        { timeout: 5000 }
      );
      if (geoBtn) {
        await geoBtn.click();
        console.log("🇪🇸 Confirmed: continue on Spain");
        await sleep(500);
      }
    } catch {}

    // Wait for first products to render
    await page.waitForSelector("li.product-grid-product", { timeout: 30000 });
    console.log("✅ Product grid loaded — fetching items one by one…\n");

    // ── Scrape-as-you-scroll loop ───────────────────────────────────────
    // Instead of pre-scrolling everything, we:
    //   1. Grab all currently loaded cards
    //   2. Process only the NEW ones we haven't seen yet
    //   3. Scroll down a bit to trigger lazy-load
    //   4. Repeat until no new cards appear

    const seenProductKeys = new Set();
    let inserted = 0;
    let cardIndex = 0;
    let noNewCardRounds = 0;

    while (true) {
      // Get all card elements currently in the DOM
      const allCards = await page.$$("li.product-grid-product._product");

      let foundNew = false;

      for (let i = cardIndex; i < allCards.length; i++) {
        const handle = allCards[i];

        // Get unique key to avoid re-processing
        const key = await handle.evaluate((el) =>
          el.getAttribute("data-productkey")
        );
        if (seenProductKeys.has(key)) continue;
        seenProductKeys.add(key);
        foundNew = true;

        // Scroll card into view
        await handle.evaluate((el) =>
          el.scrollIntoView({ behavior: "smooth", block: "center" })
        );
        await sleep(100);

        // Green highlight
        await handle.evaluate((el) => {
          el.style.outline = "3px solid #00ff88";
          el.style.outlineOffset = "-3px";
        });

        // Extract data
        const data = await extractCard(handle);

        if (!data.name) {
          await handle.evaluate((el) => (el.style.outline = "none"));
          continue;
        }

        // Insert into DB (one row per color variant)
        const colorList = data.colors.length > 0 ? data.colors : [null];
        for (const color of colorList) {
          try {
            await insertItem({
              productId: data.productId,
              name: data.name,
              price: data.price,
              currency: data.currency,
              color,
              url: data.url,
              imageUrl: data.imageUrl,
            });
            inserted++;
          } catch (err) {
            console.error(`  ⚠️  DB: ${err.message}`);
          }
        }

        cardIndex = i + 1;

        const colorStr = data.colors.length ? data.colors.join(", ") : "—";
        console.log(
          `  [${String(seenProductKeys.size).padStart(3)}] ${data.name}  |  ${data.price} ${data.currency}  |  ${colorStr}`
        );

        // Fade highlight
        await handle.evaluate((el) => {
          el.style.outline = "2px solid rgba(0,255,136,0.15)";
        });
      }

      // Scroll down to trigger more lazy-loaded items
      await page.evaluate(() => window.scrollBy(0, 600));
      await sleep(800);

      if (!foundNew) {
        noNewCardRounds++;
        // After 5 rounds with no new cards, we're done
        if (noNewCardRounds >= 5) break;
        // Wait a bit longer for lazy content
        await sleep(1500);
      } else {
        noNewCardRounds = 0;
      }
    }

    console.log(`\n${"─".repeat(60)}`);
    console.log(`🛍️  Unique cards scraped:  ${seenProductKeys.size}`);
    console.log(`✅ DB rows inserted:      ${inserted}`);
    console.log(`${"─".repeat(60)}\n`);

    console.log("👀 Browser stays open 5s for review…");
    await sleep(5000);

    await browser.close();
    await pool.end();
    console.log("🏁 Done!");
  } catch (err) {
    console.error("❌ Fatal error:", err);
    process.exit(1);
  }
})();