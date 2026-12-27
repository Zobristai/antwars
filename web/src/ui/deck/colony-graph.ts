/** The standings above the two plots are also their colour key. */
import { TICK_MS } from "../../../../src/live/snapshot.ts";
import type { ColonyStory } from "../../colony-story.ts";
import { glyphMarkup, markWords, replayTime } from "../../replay-events.ts";
import { COLONY_INK, h } from "../dom.ts";

function explanation({ end, mark: { event, swing } }: ColonyStory, names: string[]): string {
  if (swing && end.winner !== null) {
    const name = names[end.winner], { before, after } = swing;
    if (before > 0) return `${name} widened its lead from ${before} to ${after} ants.`;
    if (after < 0) return `${name} cut the gap from ${-before} to ${-after} ants.`;
    if (after === 0) return `${name} drew level from ${-before} ants behind.`;
    if (before === 0) return `${name} went from level to ${after} ants ahead.`;
    return `${name} went from ${-before} ants behind to ${after} ahead.`;
  }
  if (event?.kind === "nest") return `${names[event.colony!]} lost the first nest.`;
  if (event?.kind === "food") return `${names[event.colony!]} took the lead in food deliveries.`;
  return event ? "The first major fight began." : "The match ended.";
}

function plot(doc: Document, story: ColonyStory, names: string[], metric: "ants" | "food", time: string): HTMLElement {
  const label = metric === "ants" ? "Ants alive" : "Food stored";
  const lines = story.series.map(s => s[metric]);
  const last = lines[0].length - 1, index = story.mark.index;
  let peak = 1;
  for (const line of lines) for (const count of line) peak = Math.max(peak, count);
  const step = peak <= 200 ? 20 : peak <= 1000 ? 50 : 500;
  const top = Math.ceil(peak / step) * step;
  const row = h(doc, "div", "rd-plot");
  row.setAttribute("role", "img");
  row.setAttribute("aria-label", `${label} at ${time}: ` + lines.map((line, c) => `${names[c]} ${line[index]} (final ${line[last]})`).join(", "));
  const area = h(doc, "div", "rd-grid");
  area.append(h(doc, "span", "rd-high", top.toLocaleString("en")), h(doc, "span", "rd-low", "0"));
  const ns = "http://www.w3.org/2000/svg";
  const svg = doc.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${last || 1} ${top}`);
  svg.setAttribute("preserveAspectRatio", "none");
  area.append(svg);
  for (const [c, line] of lines.entries()) {
    // Keep every change at its recorded tick; only omit intermediate points on straight runs.
    const points: string[] = [];
    for (let i = 0; i <= last; i++) {
      if (i && i < last && line[i] - line[i - 1] === line[i + 1] - line[i]) continue;
      points.push(`${i},${top - line[i]}`);
    }
    const path = doc.createElementNS(ns, "polyline");
    path.setAttribute("points", points.join(" "));
    path.setAttribute("stroke", COLONY_INK[c]);
    svg.append(path);
    const dot = h(doc, "span", "rd-point");
    dot.style.background = COLONY_INK[c];
    dot.style.top = `${100 * (1 - line[index] / top)}%`;
    area.append(dot);
  }
  row.append(h(doc, "span", "rd-metric", label), area);
  return row;
}

export function colonyGraph(doc: Document, story: ColonyStory, colonies: readonly string[]): HTMLElement {
  const names = colonies.map(name => name.replace(/ Colony$/, ""));
  const { event, index, swing } = story.mark;
  const last = story.series[0].ants.length - 1;
  const time = replayTime(index * TICK_MS);
  const section = h(doc, "section", "rd-story");
  section.style.setProperty("--rd-mark", `${last ? index / last * 100 : 100}%`);
  const heading = h(doc, "div", "rd-story-head");
  const kind = h(doc, "span", "rd-event");
  if (event) kind.innerHTML = glyphMarkup(event.kind);
  kind.append(`${event ? markWords(event)[0] : "Finish"} · ${time}`);
  heading.append(h(doc, "span", "rd-label", swing ? "Turning point" : "Match highlight"), kind);
  const times = h(doc, "div", "rd-times");
  for (let i = 0; i <= 4; i++) times.append(h(doc, "span", "", replayTime(i * last * TICK_MS / 4)));
  section.append(heading, h(doc, "p", "rd-explanation", explanation(story, names)),
    plot(doc, story, names, "ants", time), plot(doc, story, names, "food", time), times);
  return section;
}
