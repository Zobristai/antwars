/**
 * A page that must be on the 3D board. The stills run labels everything it writes 3d, and --dist can serve it an older
 * build, which may start on its 2D board or reload onto it later (3D failing to start, lost, or too slow), in either engine.
 * So each page is asked which renderer it is on when it opens, and again after each still or measurement taken of it.
 */
import type { Browser, Page, PageScreenshotOptions } from "playwright-core";
import type { ClientInfo } from "../src/main.ts";
import { openClient, type ClientPage, type OpenOptions } from "./browser.ts";

/** The page's client info, throwing unless the document now in the page started on the 3D board. */
export async function requireBoard(page: Pick<Page, "evaluate" | "waitForFunction">): Promise<ClientInfo> {
  // The entry script loads the module that sets the page's API after the load event.
  await page.waitForFunction(() => window.__antwar !== undefined);
  const info = await page.evaluate(() => window.__antwar.ready);
  if (!/babylon/i.test(info.rendererName)) throw new Error(`the page is not on the 3D board (renderer ${info.rendererName})`);
  return info;
}

/** openClient, refusing a page that did not start on the 3D board. */
export async function openBoard(browser: Browser, options: OpenOptions): Promise<ClientPage> {
  const client = await openClient(browser, options);
  try {
    await requireBoard(client.page);
  } catch (e) {
    await client.close();
    throw e;
  }
  return client;
}

/** A still of the 3D board's page. It is checked after the shot: a page never returns to 3D by itself, so the shot was of 3D too. */
export async function boardStill(page: Pick<Page, "evaluate" | "waitForFunction" | "screenshot">, options: PageScreenshotOptions): Promise<Buffer> {
  const still = await page.screenshot(options);
  await requireBoard(page);
  return still;
}
