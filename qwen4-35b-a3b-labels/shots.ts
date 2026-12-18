import { chromium } from "<antwars checkout>/node_modules/playwright-core/index.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fontconfigFor, applyTextSize } from "<antwars checkout>/web/render-check/fonts.ts";
import { readFixtures, readSnapshot, serveSite } from "<antwars checkout>/web/render-check/serve.ts";
import { viewport } from "<antwars checkout>/web/render-check/check.ts";

const OUT = "<out>/shots";
const DIST = "<antwars checkout>/web/dist";
const CHROME = process.env.CHROME_BIN!;
const FLAGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--no-sandbox"];
const NAMES = ["Qwen4 35B A3B", "Gemini 4 Hydrogen", "Gemini 4 Argon"];
const snapshot = await readSnapshot();
const fixtures = await readFixtures(["<antwars checkout>/web/render-check/fixtures.json", "<out>/qwen4-35b-a3b-leaderboard-fixture.json"]);
const results: unknown[] = [];
for (const typeface of ["Roboto", "Liberation Sans"] as const) {
  const conf = await fontconfigFor(typeface, join(OUT, ".fontconfig"));
  const browser = await chromium.launch({ executablePath: CHROME, args: FLAGS, env: { ...process.env, FONTCONFIG_FILE: conf } });
  const slug = typeface.toLowerCase().replace(/ /g, "-");
  for (const width of [1280, 390, 320]) for (const textSize of [16, 32] as const) {
    const context = await browser.newContext({ ...viewport(width), timezoneId: "UTC", locale: "en-GB", reducedMotion: "reduce" });
    await context.clock.setFixedTime(new Date(snapshot.recordedAt));
    const served = await serveSite(context, { dist: DIST, snapshot, fixtures, rulesPage: () => "" });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", e => errors.push(String(e)));
    await applyTextSize(page, textSize);
    await page.goto("http://localhost/?page=leaderboard".replace("http://localhost", (await import("<antwars checkout>/web/render-check/serve.ts")).ORIGIN));
    await page.getByText("Qwen4 35B A3B").first().waitFor({ state: "attached", timeout: 20000 });
    await page.waitForTimeout(500);
    const dir = join(OUT, slug); await mkdir(dir, { recursive: true });
    const tag = `${width}-${textSize}px`;
    await page.screenshot({ path: join(dir, `leaderboard-3e6de7d-${tag}-full.png`), fullPage: true });
    const rows = await page.evaluate((names) => {
      const out: { i: number; text: string; nameLines: number; cut: boolean; spare: number | null }[] = [];
      const all = [...document.querySelectorAll("*")].filter(el => el.children.length === 0 && names.some(n => (el.textContent ?? "").trim() === n) && (el as HTMLElement).getClientRects().length > 0 && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== "hidden");
      all.forEach((el, i) => {
        const row = (el.closest("tr, li, [role=row]") ?? el.parentElement!.parentElement!) as HTMLElement;
        row.setAttribute("data-ant725", String(i));
        const r = el.getBoundingClientRect(); const lh = parseFloat(getComputedStyle(el).lineHeight) || r.height;
        const cell = (el.closest("td, [role=cell]") ?? el.parentElement!) as HTMLElement;
        out.push({ i, text: row.innerText.replace(/\s+/g, " ").trim(), nameLines: Math.round(r.height / lh), cut: cell.scrollWidth > cell.clientWidth + 0.5, spare: cell.clientWidth ? (cell.clientWidth - cell.scrollWidth) / cell.clientWidth : null });
      });
      return out;
    }, NAMES);
    for (const row of rows) {
      const kind = row.text.includes("Qwen4 35B A3B") ? "qwen4-35b-a3b" : "compare";
      await page.locator(`[data-ant725="${row.i}"]`).screenshot({ timeout: 5000, path: join(dir, `leaderboard-3e6de7d-${tag}-${kind}-${row.i}.png`) }).catch(e => { row.text += " [no crop: " + String(e).slice(0, 80) + "]"; });
    }
    results.push({ typeface, width, textSize, errors, unanswered: served.unanswered, fixturesUsed: [...served.fixturesUsed], rows });
    await context.close();
  }
  await browser.close();
}
await writeFile(join(OUT, "rows.json"), JSON.stringify(results, null, 1));
console.log("done");
