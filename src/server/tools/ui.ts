import { z } from "zod";
import { defineTool } from "./types";
import { UI_CATALOG_REFERENCE, validateSurface } from "../../shared/ui-spec";

/** Given with the first message that calls for it, or when render_ui is called without a spec. */
export const UI_CATALOG = `render_ui catalog. ${UI_CATALOG_REFERENCE}
Example:
{"type":"card","title":"Loan payment","children":[{"type":"grid","cols":3,"children":[{"type":"input","id":"amount","label":"Amount","kind":"number","value":250000,"min":0,"step":1000},{"type":"input","id":"rate","label":"Rate %","kind":"slider","value":6,"min":0,"max":15,"step":0.1},{"type":"input","id":"years","label":"Years","kind":"slider","value":30,"min":1,"max":40}]},{"type":"grid","cols":2,"children":[{"type":"metric","label":"Monthly payment","expr":"pmt(rate/100/12, years*12, amount)","format":"currency"},{"type":"metric","label":"Total interest","expr":"pmt(rate/100/12, years*12, amount)*years*12 - amount","format":"currency"}]}]}`;

/**
 * How to build a good render_app answer: OpenIntelligentUI's visualization and diagram skills, cut down to what a model
 * gets wrong without them. Given with the first message that calls for it.
 */
export const APP_GUIDE = `render_app guide.
- It appears inside the answer: transparent, no outer card, no page title. It grows with its content; never size by the window.
- Write css, then html that already explains itself without scripts, then js.
- Styled for light and dark already: buttons, inputs, and the theme variables. In SVG: text classes t, ts (small), th (strong); arr for arrows; c-blue, c-teal, c-purple, c-coral, c-amber, c-green, c-red, c-gray on a shape or its group. Colour carries meaning; 2 or 3 are enough. Diagrams: <svg width="100%" viewBox="0 0 680 H">, about 8 units of width per letter, at most 4 boxes per row.
- Libraries by name, inside an async function: const THREE = await import("three"); const { OrbitControls } = await import("three/examples/jsm/controls/OrbitControls.js"). Also d3, gsap, chart.js (default export Chart). Catch a failed import and say so on the page.
- 3D: lights, a three-quarter view, labelled axes, a canvas of fixed height that follows the width.
- Maps: Leaflet 1.9.4 from cdn.jsdelivr.net/npm, tiles https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x} (detailed only in the US), attribution "USGS The National Map". A line between stops is a sketch, not directions.
- Every control works, has a label and a Reset. Check inputs: no NaN, no division by zero. Mark made-up numbers as illustrative. Nothing starts moving under prefers-reduced-motion.
- Sliders and filters work locally. locus.sendPrompt(text) only when the user clicks a button that says so.`;

export const renderUi = defineTool({
  name: "render_ui",
  description:
    "Show a table, chart, comparison, steps, timeline or live calculator, built from catalog components. If the catalog is not in the conversation yet, call this without arguments to get it.",
  schema: z.object({
    title: z.string().max(120).optional(),
    spec: z.record(z.string(), z.unknown()).optional(),
  }),
  noOffload: true,
  async run({ title, spec }, ctx) {
    const known = ctx.inContext(UI_CATALOG);
    if (!spec) return { content: known ? "The catalog is already in this conversation. Call render_ui with a spec." : UI_CATALOG, view: { summary: "Looked up the components" } };
    const check = validateSurface(spec);
    if (!check.ok)
      return {
        content: `The UI spec is invalid, so nothing was shown:\n- ${check.errors.join("\n- ")}\nFix these and call render_ui again with the full corrected spec.${known ? "" : `\n${UI_CATALOG}`}`,
        error: true,
        view: { error: check.errors.join("; ") },
      };
    return {
      content: `Shown to the user (${check.count} components). Do not repeat its contents; add at most a short note.`,
      view: { summary: title ?? "Interactive answer" },
    };
  },
});

export const renderApp = defineTool({
  name: "render_app",
  description:
    "Show something to explore, inside the answer: diagram, map, 3D model, simulation, game, interactive explanation. Not for calculators, tables or charts.",
  schema: z.object({
    title: z.string().max(120),
    height: z.number().int().min(120).max(1600).optional().describe("px"),
    css: z.string().max(40000).optional().describe("Theme variables: --bg --surface --text --muted --border --accent --radius --font"),
    html: z.string().max(80000).describe("Body markup only"),
    js: z.string().max(80000).optional().describe("Classic script. localStorage is kept. locus.sendPrompt(text) asks the assistant. Libraries: await import('three'), d3, gsap, chart.js"),
  }),
  noOffload: true,
  async run({ title, html, js, css, height }, ctx) {
    const size = html.length + (js?.length ?? 0);
    const errors = await ctx.services.tryApp({ title, html, js, css, height });
    if (errors?.length)
      return {
        content: `The app was tried and does not work:\n- ${errors.join("\n- ")}\nFix the cause and call render_app again with the whole app.`,
        error: true,
        view: { summary: title, error: errors.join("; ") },
      };
    return {
      content: `Shown to the user (${size} characters). Do not repeat its code.`,
      view: { summary: title },
    };
  },
});
