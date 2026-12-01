import { at } from "./layout";
import { useLayout } from "./LayoutContext";
import "./DealerButton.css";

export default function DealerButton({ seat }: { seat: number }) {
  const layout = useLayout();
  if (seat < 0) return null;
  return (
    <div className="dealer-button" style={at(layout.dealer[seat])}>
      D
    </div>
  );
}
