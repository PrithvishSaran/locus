---
name: web-pages-and-svg
description: Make a web page, landing page, HTML prototype, dashboard mock-up, poster, icon, logo or SVG illustration as an artifact that works on its own.
---

Use artifact_create with kind html or svg. For something small to explore inside the answer, use render_app instead. For the look of a page, also load the skill frontend-design.

# HTML
- One complete file: <!doctype html>, <title>, viewport, all CSS and JS inside. It runs in a sandbox without a server, cookies or localStorage.
- Libraries by name in <script type="module">: import * as THREE from "three"; also gsap, d3, chart.js. Everything else from cdn.jsdelivr.net or esm.sh with a version.
- No picture files exist. Draw with SVG or CSS, or use a flat colour block with a caption that says what belongs there. Never link a picture you have not seen.
- Decide first, in one line each: what the page is for, who reads it, one typeface pair, one accent colour, one memorable thing. Take them from the subject, not from habit.
- CSS variables for colour, type and spacing. Grid or flex with gap. It works at 360 px without sideways scrolling, and with prefers-color-scheme and prefers-reduced-motion.
- Real words, no lorem ipsum. Buttons say what they do. Every control works, or is not there.
- Semantic elements, one h1, labels on fields, visible focus, contrast of at least 4.5 to 1.

# SVG
- Set viewBox and xmlns, no fixed width or height. Add <title>. Round coordinates to whole or half units.
- Icon: viewBox 0 0 24 24, fill none, stroke currentColor, stroke-width 1.5, round caps and joins, 2 units of margin, at most a few paths. A set shares all of these.
- Logo: one idea, readable at 16 px, works in a single colour. Text as <text> depends on the reader's fonts, so say so.
- Illustration: background, middle, front as named groups, one light direction, 3 to 5 colours, <defs> for gradients and repeated shapes with <use>.
- Diagram: 680 units wide, boxes 44 to 56 high, 60 between them, 14 px labels. Allow 8 units per letter and widen the box before the text overflows. Connectors need fill="none".
- Check by calculation: nothing outside the viewBox, no label over a line, ends of lines touch the shapes.

# Afterwards
Improve it with artifact_edit. Do not describe the code; say what it shows and which one decision the user may want to change.
