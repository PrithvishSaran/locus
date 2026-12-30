/**
 * The design system of generated apps, ported from OpenIntelligentUI (https://github.com/CopilotKit/OpenIntelligentUI).
 * MIT License, Copyright (c) Atai Barkai. Changed here: its colour names point at Locus's theme instead of the system's,
 * and the light and dark palettes are one rule each.
 */

/** Library names an app can import, as `await import("three")`. Loaded from esm.sh when an app asks for one. */
const LIBRARIES = {
  three: "https://esm.sh/three@0.180.0",
  "three/": "https://esm.sh/three@0.180.0/",
  gsap: "https://esm.sh/gsap@3.13.0",
  "gsap/": "https://esm.sh/gsap@3.13.0/",
  d3: "https://esm.sh/d3@7.9.0",
  // The /auto build: charts work without registering their parts first.
  "chart.js": "https://esm.sh/chart.js@4.5.0/auto",
  "chart.js/": "https://esm.sh/chart.js@4.5.0/",
};
export const IMPORTMAP = `<script type="importmap">${JSON.stringify({ imports: LIBRARIES })}</script>`;

/** Where scripts may come from. The server's trial run allows the same. */
export const LIBRARY_HOSTS = ["https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com", "https://cdnjs.cloudflare.com"];

const THEME = `:root{
--color-background-primary:var(--bg);--color-background-secondary:var(--surface);--color-background-tertiary:var(--surface-2);
--color-background-info:light-dark(#E6F1FB,#0C447C);--color-background-danger:light-dark(#FCEBEB,#501313);--color-background-success:light-dark(#EAF3DE,#173404);--color-background-warning:light-dark(#FAEEDA,#412402);
--color-text-primary:var(--text);--color-text-secondary:var(--muted);--color-text-tertiary:var(--muted);
--color-text-info:light-dark(#185FA5,#85B7EB);--color-text-danger:light-dark(#A32D2D,#F09595);--color-text-success:light-dark(#3B6D11,#97C459);--color-text-warning:light-dark(#854F0B,#EF9F27);
--color-border-primary:light-dark(#0006,#fff6);--color-border-secondary:light-dark(#0000004d,#ffffff4d);--color-border-tertiary:light-dark(#00000026,#ffffff26);
--font-sans:var(--font);--font-mono:ui-monospace,Consolas,monospace;--border-radius-md:8px;--border-radius-lg:12px;--border-radius-xl:16px}`;

/** fill, stroke, deep (text when light, fill when dark), stroke when dark, text when dark */
const PALETTE: Record<string, [string, string, string, string, string]> = {
  purple: ["#EEEDFE", "#534AB7", "#3C3489", "#AFA9EC", "#CECBF6"],
  teal: ["#E1F5EE", "#0F6E56", "#085041", "#5DCAA5", "#9FE1CB"],
  coral: ["#FAECE7", "#993C1D", "#712B13", "#F0997B", "#F5C4B3"],
  pink: ["#FBEAF0", "#993556", "#72243E", "#ED93B1", "#F4C0D1"],
  gray: ["#F1EFE8", "#5F5E5A", "#444441", "#B4B2A9", "#D3D1C7"],
  blue: ["#E6F1FB", "#185FA5", "#0C447C", "#85B7EB", "#B5D4F4"],
  green: ["#EAF3DE", "#3B6D11", "#27500A", "#97C459", "#C0DD97"],
  amber: ["#FAEEDA", "#854F0B", "#633806", "#EF9F27", "#FAC775"],
  red: ["#FCEBEB", "#A32D2D", "#791F1F", "#F09595", "#F7C1C1"],
};
const SHAPE = ":is(rect,circle,ellipse,path,polygon)";

const SVG = `svg text.t{font:400 14px var(--font);fill:var(--text)}svg text.ts{font:400 12px var(--font);fill:var(--muted)}svg text.th{font:500 14px var(--font);fill:var(--text)}
svg .box>${SHAPE}{fill:var(--surface);stroke:var(--color-border-tertiary)}svg .node{cursor:pointer}svg .node:hover{opacity:.8}
svg .arr{stroke:var(--muted);stroke-width:1.5;fill:none}svg .leader{stroke:var(--muted);stroke-width:.5;stroke-dasharray:4 4;fill:none}
${Object.entries(PALETTE)
  .map(([name, [fill, stroke, deep, strokeDark, textDark]]) => {
    const line = `light-dark(${stroke},${strokeDark})`;
    return `svg .c-${name}>${SHAPE},svg ${SHAPE}.c-${name}{fill:light-dark(${fill},${deep});stroke:${line}}svg .c-${name} text:is(.t,.th){fill:light-dark(${deep},${textDark})}svg .c-${name} text.ts{fill:${line}}`;
  })
  .join("\n")}`;

const FORMS = `*{box-sizing:border-box}html{background:transparent}
body{margin:0;padding:2px;height:auto!important;min-height:0!important;background:transparent;color:var(--text);font:15px/1.6 var(--font);-webkit-font-smoothing:antialiased}
button,input,select,textarea{font:inherit;font-size:14px;color:inherit}
button{padding:6px 14px;border:1px solid var(--color-border-secondary);border-radius:var(--radius);background:transparent;cursor:pointer;transition:background .15s,transform .1s}
button:hover{background:var(--surface-2)}button:active{transform:scale(.98)}button:disabled{opacity:.5;cursor:default}
input:not([type]),input:is([type=text],[type=number],[type=email],[type=search],[type=date],[type=time]),select,textarea{padding:6px 10px;min-height:36px;border:1px solid var(--color-border-secondary);border-radius:var(--radius);background:var(--surface);transition:border-color .15s}
textarea{min-height:80px;resize:vertical}select option{background:var(--surface);color:var(--text)}
input[type=range],input[type=checkbox],input[type=radio]{accent-color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:1px}a{color:var(--accent)}
@keyframes fadeSlideIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}`;

export const DESIGN_CSS = `${THEME}\n${FORMS}\n${SVG}`;
