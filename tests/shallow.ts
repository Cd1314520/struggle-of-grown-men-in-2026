// Renders one component without a page, so a test can press its buttons and type in its fields. Only the
// component itself runs: what it renders stays an element whose props the test reads and calls. Effects do not run.
import * as React from "react";
import type { ReactElement, ReactNode } from "react";

type Props = Record<string, unknown>;
interface Slot {
  value: unknown;
  set?: (next: unknown) => void;
}
const internals = (React as unknown as Record<string, { H: unknown }>)["__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"];

export function shallow<P>(component: (props: P) => ReactNode, first: P, contexts = new Map<unknown, unknown>()) {
  if (!internals) throw new Error("React keeps its hooks somewhere else now");
  const slots: Slot[] = [];
  let props = first;
  let changed = false;
  let tree: ReactNode = null;
  const render = () => {
    let at = 0;
    const slot = (make: () => unknown) => (slots[at++] ??= { value: make() });
    const state = (initial: unknown) => {
      const s = slot(() => (typeof initial === "function" ? (initial as () => unknown)() : initial));
      s.set ??= next => {
        const value = typeof next === "function" ? (next as (v: unknown) => unknown)(s.value) : next;
        changed ||= !Object.is(value, s.value);
        s.value = value;
      };
      return [s.value, s.set];
    };
    const hooks = {
      useState: state,
      useRef: (initial: unknown) => slot(() => ({ current: initial })).value,
      useMemo: (make: () => unknown) => make(),
      useCallback: (fn: unknown) => fn,
      useId: () => "id",
      useContext: (context: { _currentValue: unknown }) => (contexts.has(context) ? contexts.get(context) : context._currentValue),
      useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
      useEffect: () => undefined,
      useLayoutEffect: () => undefined,
      useInsertionEffect: () => undefined,
      useDebugValue: () => undefined,
    };
    const before = internals.H;
    internals.H = hooks;
    try {
      do {
        at = 0;
        changed = false;
        tree = component(props);
      } while (changed as boolean);
    } finally {
      internals.H = before;
    }
  };
  const elements = () => {
    render();
    const out: ReactElement<Props>[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach(walk);
      else if (React.isValidElement<Props>(node)) {
        out.push(node);
        Object.values(node.props).forEach(walk);
      }
    };
    walk(tree);
    return out;
  };
  render();
  return {
    rerender: (next: P) => {
      props = next;
    },
    // The props of the first element of this type that also fits, or undefined.
    props: (type: unknown, fits: (props: Props) => boolean = () => true) => elements().find(e => e.type === type && fits(e.props))?.props,
    any: (fits: (props: Props) => boolean) => elements().find(e => fits(e.props))?.props,
  };
}

// Calls a handler prop, such as onClick.
export function press(props: Props | undefined, name: string, ...args: unknown[]) {
  const handler = props?.[name];
  if (typeof handler !== "function") throw new Error(`nothing to call: ${name}`);
  return (handler as (...a: unknown[]) => unknown)(...args);
}
