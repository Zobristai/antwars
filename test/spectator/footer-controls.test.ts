import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("footer control wiring", () => {
  it("removes only the 3D view toggle, not the opening pose, framing or zoom", () => {
    const source = read("web/src/board3d/main3d.ts");
    expect(source).not.toContain("aw-view-toggle");
    expect(source).not.toContain("overlays.addBoardControl(");
    expect(source).toContain('showView("tilted")');
    expect(source).toContain("wholeBoardRef = () => showView(viewName)");
    expect(source).toContain("zoomAt: (f)");
  });
});
