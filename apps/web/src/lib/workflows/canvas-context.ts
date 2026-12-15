import { getContext, setContext } from "svelte";

/**
 * What a card or an edge label on the canvas may ask the editor to do. Passed by
 * context because the canvas library renders those components itself and gives them
 * only their own data.
 */
export interface CanvasActions {
  readonly editable: boolean;
  insert(edgeId: string, type: string): void;
  setCondition(edgeId: string, when: string): void;
  /** Marks the edge as the main path out of its node, or takes the mark off. */
  setMain(edgeId: string, on: boolean): void;
  removeEdge(edgeId: string): void;
  /** The card whose lines show their folded names: the one under a mouse pointer, else the selected one. */
  activeNode(): string | null;
}

const KEY = Symbol("pdmux.workflow-canvas");

export function provideCanvasActions(actions: CanvasActions): void {
  setContext(KEY, actions);
}

export function useCanvasActions(): CanvasActions {
  const actions = getContext<CanvasActions | undefined>(KEY);
  if (!actions) throw new Error("A workflow canvas component is used outside the canvas");
  return actions;
}
