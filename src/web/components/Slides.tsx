import type { CSSProperties } from "react";
import type { Deck, Paragraph, Shape } from "../ooxml";

const pc = (n: number) => `${n * 100}%`;

function Paragraphs({ ps, width }: { ps: Paragraph[]; width: number }) {
  // Type is sized by the slide's own width, so a slide of any size looks the same.
  const size = (pt: number) => `${(pt / width) * 100}cqw`;
  return (
    <>
      {ps.map((p, i) => (
        <p key={i} style={{ textAlign: p.align, paddingLeft: p.bullet || p.level ? size(18 * (p.level + 1)) : undefined, fontSize: size(p.runs[0]?.size ?? 18) }}>
          {p.bullet && <span className="slide__bullet" style={{ marginLeft: size(-16), width: size(16) }}>{p.bullet}</span>}
          {p.runs.map((r, j) => (
            <span key={j} style={{ fontSize: size(r.size), fontWeight: r.bold ? 700 : undefined, fontStyle: r.italic ? "italic" : undefined, textDecoration: r.underline ? "underline" : undefined, color: r.color }}>
              {r.text}
            </span>
          ))}
          {!p.runs.length && "\u00a0"}
        </p>
      ))}
    </>
  );
}

function Item({ s, width }: { s: Shape; width: number }) {
  const thin = Math.min(s.w, s.h) < 0.001;
  const style: CSSProperties = {
    left: pc(s.x),
    top: pc(s.y),
    width: pc(s.w),
    [s.table ? "minHeight" : "height"]: pc(s.h),
    transform: s.turn ? `rotate(${s.turn}deg)` : undefined,
    background: s.fill,
    border: s.line && !thin ? `1px solid ${s.line}` : undefined,
    outline: s.line && thin ? `1px solid ${s.line}` : undefined,
    borderRadius: s.round ? "50%" : undefined,
    justifyContent: s.anchor,
  };
  if (s.image) return <img className="slide__item" style={style} src={s.image} alt="" />;
  if (s.missing) return <div className="slide__item slide__missing" style={style}>{s.missing}, not shown here</div>;
  if (s.table)
    return (
      <table className="slide__item slide__table" style={style}>
        <tbody>
          {s.table.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>
                  <Paragraphs ps={c} width={width} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    );
  return (
    <div className="slide__item" style={style}>
      {s.text && <Paragraphs ps={s.text} width={width} />}
    </div>
  );
}

export function Slides({ deck }: { deck: Deck }) {
  return (
    <div className="slides">
      {deck.slides.map((s, i) => (
        <figure key={i}>
          <div className="slide" style={{ aspectRatio: deck.ratio, background: s.background }}>
            {s.shapes.map((x, j) => (
              <Item key={j} s={x} width={deck.width} />
            ))}
          </div>
          <figcaption className="muted num">
            {i + 1} of {deck.slides.length}
          </figcaption>
        </figure>
      ))}
    </div>
  );
}
