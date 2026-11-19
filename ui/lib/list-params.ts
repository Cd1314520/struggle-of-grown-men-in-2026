import { useEffect, useState } from "react";
import { route, setParams, useRoute } from "./router";

export const PAGE_SIZE = 50;

export function useListParams() {
  const { page: section, parts, params } = useRoute();
  const scope = section === "archive" ? `archive/${parts[0] ?? "held"}` : section;
  const q = params.get("q") ?? "";
  const [draft, setDraft] = useState(q);
  const [seen, setSeen] = useState({ q, scope });
  if (seen.q !== q || seen.scope !== scope) {
    setSeen({ q, scope });
    setDraft(q);
  }
  useEffect(() => {
    if (draft === q) return;
    const t = setTimeout(() => {
      if (draft.trim()) setParams({ q: draft, page: null });
      else {
        setDraft("");
        setParams({ q: null, page: null });
      }
    }, 200);
    return () => {
      clearTimeout(t);
    };
  }, [draft, q, scope]);
  const page = Math.max(1, Number(params.get("page")) || 1);
  return {
    group: params.get("group"),
    sort: params.get("sort"),
    filters: params.getAll("filter"),
    q,
    search: draft,
    page,
    offset: (page - 1) * PAGE_SIZE,
    setSearch: setDraft,
    setGroup: (group: string | null) => {
      setParams({ group, page: null });
    },
    setSort: (sort: string | null) => {
      setParams({ sort, page: null });
    },
    toggleFilter: (key: string) => {
      const now = route().params.getAll("filter");
      setParams({ filter: now.includes(key) ? now.filter(f => f !== key) : [...now, key], page: null });
    },
    clearFilters: () => {
      setParams({ filter: null, page: null });
    },
    setOffset: (offset: number) => {
      setParams({ page: offset ? String(Math.floor(offset / PAGE_SIZE) + 1) : null });
    },
  };
}
