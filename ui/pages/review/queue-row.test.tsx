import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ListRow } from "../../../src/api-types";
import { TooltipProvider } from "../../components/ui";
import { QueueRow } from "./queue-row";

const row = (is_new: boolean) =>
  ({
    id: 1,
    title: "Firmware Intern",
    company: "Acme",
    location: null,
    note: null,
    score: 80,
    appliedThere: 0,
    opened_at: Date.parse("2026-12-20T12:00:00Z"),
    is_new,
  }) as ListRow;
const html = (is_new: boolean) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <QueueRow job={row(is_new)} threshold={65} newDays={14} underCompany={false} link={{ href: "#review/1" } as Parameters<typeof QueueRow>[0]["link"]} />
    </TooltipProvider>,
  );

describe("a row in Review", () => {
  it("shows New beside the title of a new posting, outside the title's two-line clamp", () => {
    expect(html(true)).toMatch(/line-clamp-2[^>]*>Firmware Intern<\/div><span[^>]*><span[^>]*>New<\/span>/);
  });

  it("shows it once, there at every width", () => {
    expect(html(true).match(/>New</g)).toHaveLength(1);
    expect(html(true)).not.toMatch(/class="[^"]*(?:sm:hidden|max-sm:hidden)[^"]*"[^>]*>(?:<[^>]*>)*New</);
  });

  it("shows no badge on an older one", () => {
    expect(html(false)).toContain("Firmware Intern");
    expect(html(false)).not.toContain(">New<");
  });
});
