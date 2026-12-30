import { memo } from "react";
import { openPath } from "../actions";
import { onMarkdownClick, renderBlocks } from "../markdown";

const Block = memo(function Block({ html }: { html: string }) {
  return <div className="md-block" dangerouslySetInnerHTML={{ __html: html }} />;
});

/** Copy buttons, and links to files, which open in the side panel. */
function onClick(e: React.MouseEvent) {
  const href = (e.target as HTMLElement).closest("a")?.getAttribute("href");
  if (href && !/^(?:[a-z][\w+.-]*:|#|\/)/i.test(href)) {
    e.preventDefault();
    return void openPath(href);
  }
  onMarkdownClick(e);
}

/** Markdown rendered block by block: while an answer streams, finished blocks keep their DOM. */
export function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const blocks = renderBlocks(text);
  return (
    <div className={`md${streaming ? " is-streaming" : ""}`} onClick={onClick}>
      {blocks.map((html, i) => (
        <Block key={i} html={html} />
      ))}
    </div>
  );
}
