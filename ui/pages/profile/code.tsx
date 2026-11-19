import { Fragment } from "react";

function lineStarts(lines: readonly string[]) {
  const out: number[] = [];
  let at = 0;
  for (const l of lines) {
    out.push(at);
    at += l.length + 1;
  }
  return out;
}

export function CodeView({ text }: { text: string; file: string }) {
  const lines = text.replace(/\n$/, "").split("\n");
  const visible = lines.map((line, index) => ({ line, index }));
  const starts = lineStarts(lines);
  return (
    <div className="py-4 font-mono text-sm">
      <div className="grid grid-cols-[auto_minmax(0,1fr)]">
        {visible.map(({ line, index }) => {
          const indent = /^ *(?:(?:#|\/\/) *|- )?/.exec(line)?.[0].length ?? 0;
          return (
            <Fragment key={index}>
              <span aria-hidden className="tabular min-w-[calc(var(--list-x)+3ch+1rem)] pr-4 pl-(--list-x) text-right text-fg-subtle select-none">
                {index + 1}
              </span>
              <span
                data-at={starts[index]}
                className="pr-(--list-x) break-words whitespace-pre-wrap text-fg"
                style={indent ? { paddingLeft: `min(${indent}ch, 20vw)`, textIndent: `max(-${indent}ch, -20vw)` } : undefined}
              >
                {line}
              </span>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
