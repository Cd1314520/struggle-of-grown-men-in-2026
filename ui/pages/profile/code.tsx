import { Fragment } from "react";

function lineStarts(lines: readonly string[]) {
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  return starts;
}

export function CodeView({ text }: { text: string; file: string }) {
  const lines = text.split("\n");
  const starts = lineStarts(lines);
  return (
    <pre className="pane-body max-w-[72rem] px-(--list-x) py-4 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">
      {lines.map((line, index) => {
        const start = starts[index] ?? 0;
        return (
          <Fragment key={index}>
            {index > 0 && "\n"}
            <span data-at={start}>{line}</span>
          </Fragment>
        );
      })}
    </pre>
  );
}
