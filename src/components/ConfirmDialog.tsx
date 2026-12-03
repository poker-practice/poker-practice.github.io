import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import "./Dialog.css";

interface ConfirmDialogProps {
  title: string;
  children: ReactNode;
  /** The confirming button's label. */
  confirm: string;
  /** It deletes something (a red button). */
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

// "Are you sure?": Cancel (focused, and Esc or a tap outside) or confirm.
export default function ConfirmDialog({ title, children, confirm, danger, onConfirm, onCancel }: ConfirmDialogProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
    // On the document, so Esc closes this before it reaches the Settings
    // page (listening on the window).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="dialog-backdrop" onClick={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <h2 id="confirm-title">{title}</h2>
        {children}
        <div className="dialog-buttons">
          <button ref={cancel} className="dialog-button" onClick={onCancel}>
            Cancel
          </button>
          <button className={`dialog-button ${danger ? "danger" : "primary"}`} onClick={onConfirm}>
            {confirm}
          </button>
        </div>
      </div>
    </div>
  );
}
