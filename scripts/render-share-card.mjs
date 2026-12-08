import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const template = fileURLToPath(new URL("../site/share-card.html", import.meta.url));
const output = fileURLToPath(new URL("../site/share-card.png", import.meta.url));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
  });
  await page.goto(pathToFileURL(template).href);
  await page.screenshot({ path: output, type: "png" });
} finally {
  await browser.close();
}
console.log(`Wrote ${output}`);
