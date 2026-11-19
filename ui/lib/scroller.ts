import { WIDE } from "./media";

export function pageScroller(): HTMLElement {
  const main = document.getElementById("main");
  return main && matchMedia(WIDE).matches ? main : ((document.scrollingElement as HTMLElement | null) ?? document.documentElement);
}

export const scrollPageTop = () => {
  pageScroller().scrollTo({ top: 0 });
};
