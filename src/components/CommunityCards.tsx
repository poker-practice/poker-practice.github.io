import type { Card as CardType } from "../types";
import Card from "./Card";
import { at } from "./layout";
import { useLayout } from "./LayoutContext";
import "./CommunityCards.css";

interface CommunityCardsProps {
  cards: CardType[];
}

export default function CommunityCards({ cards }: CommunityCardsProps) {
  const layout = useLayout();
  if (cards.length === 0) return null;

  return (
    <div className="community-cards" style={at(layout.board)}>
      {cards.map((card) => (
        <Card key={card.label} card={card} />
      ))}
    </div>
  );
}
