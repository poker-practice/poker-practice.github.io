import { createContext, useContext } from "react";
import { LANDSCAPE } from "./layout";
import type { Layout } from "./layout";

// The stage geometry in use (landscape or portrait), chosen by GameTable from
// the window's shape and read by everything positioned on the stage.
export const LayoutContext = createContext<Layout>(LANDSCAPE);

export function useLayout(): Layout {
  return useContext(LayoutContext);
}
