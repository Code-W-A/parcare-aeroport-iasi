"use client";

import { useId, useRef, useState } from "react";
import { collection, deleteDoc, doc, getDocs, limit, query } from "firebase/firestore";
import { staffDb } from "../../lib/admin-live";
import { useModal } from "./booking-dialog";
import { Trash2 } from "lucide-react";

export function DeleteRecord({ resource, id, label, disabled, onDeleted, iconOnly = false }: {
  resource: "bookings" | "customers";
  id: string;
  label: string;
  disabled: boolean;
  onDeleted: () => void;
  iconOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className={iconOnly ? "button danger delete-icon" : "button danger"} disabled={disabled} onClick={() => setOpen(true)}
        aria-label={iconOnly ? `Șterge definitiv ${label}` : undefined} title={iconOnly ? `Șterge definitiv ${label}` : undefined}>
        {iconOnly ? <Trash2 size={17} aria-hidden="true" /> : "Șterge definitiv"}
      </button>
      {open && (
        <DeleteDialog resource={resource} id={id} label={label}
          onClose={() => setOpen(false)} onDeleted={onDeleted} />
      )}
    </>
  );
}

async function removeFromFirestore(resource: "bookings" | "customers", id: string) {
  const db = staffDb();
  if (resource === "bookings") {
    for (;;) {
      const audit = await getDocs(query(collection(db, `bookings/${id}/audit`), limit(20)));
      if (audit.empty) break;
      await Promise.all(audit.docs.map((row) => deleteDoc(row.ref)));
    }
  }
  await deleteDoc(doc(db, resource, id));
}

function DeleteDialog({ resource, id, label, onClose, onDeleted }: {
  resource: "bookings" | "customers";
  id: string;
  label: string;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const dialog = useModal();
  const heading = useId();
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <dialog ref={dialog} aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      if (!active.current && !busy) onClose();
    }}>
      <div className="dialog-head"><h2 id={heading}>Ștergere definitivă</h2></div>
      <div className="dialog-body">
        <p>Ștergi definitiv {label}?</p>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="button secondary" autoFocus disabled={busy} onClick={onClose}>Nu</button>
          <button type="button" className="button danger" disabled={busy}
            onClick={() => {
              if (active.current) return;
              active.current = true;
              setBusy(true);
              setError("");
              void removeFromFirestore(resource, id)
                .then(onDeleted)
                .catch((failure) => {
                  setError(failure instanceof Error ? failure.message : "Ștergerea nu a reușit.");
                  active.current = false;
                  setBusy(false);
                });
            }}>{busy ? "Se șterge…" : "Da"}</button>
        </div>
      </div>
    </dialog>
  );
}
