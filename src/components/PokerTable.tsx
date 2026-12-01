import type { ReactNode } from "react";
import { useLayout } from "./LayoutContext";
import "./PokerTable.css";

interface PokerTableProps {
  children: ReactNode;
}

// The rail + felt oval (wide in landscape, tall in portrait). Everything on the
// table is positioned absolutely on the stage, so this just draws the
// furniture behind it.
export default function PokerTable({ children }: PokerTableProps) {
  const { rail } = useLayout();
  return (
    <>
      <div className="table-rail" style={rail}>
        <div className="table-felt" />
      </div>
      {children}
    </>
  );
}
