"use client";

import { useId, useRef, useState } from "react";
import { collection, deleteDoc, doc, getDoc, getDocs, increment, limit, query, setDoc } from "firebase/firestore";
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

async function releaseBookingCounters(id: string) {
  const db = staffDb();
  const booking = await getDoc(doc(db, "bookings", id));
  const data = booking.data();
  if (!data || data.bookingStatus !== "confirmed") return;
  const days = new Map<string, { arrivals: number; departures: number }>();
  const subtract = (day: unknown, field: "arrivals" | "departures") => {
    if (typeof day !== "string" || !day) return;
    const current = days.get(day) || { arrivals: 0, departures: 0 };
    current[field] -= 1;
    days.set(day, current);
  };
  subtract(data.arrivalDay, "arrivals");
  subtract(data.departureDay, "departures");
  await Promise.all([...days].map(([day, delta]) => setDoc(doc(db, "dailyStats", day), {
    ...(delta.arrivals ? { arrivals: increment(delta.arrivals) } : {}),
    ...(delta.departures ? { departures: increment(delta.departures) } : {}),
  }, { merge: true })));
  if (data.movementStatus === "parked")
    await setDoc(doc(db, "liveStats", "parking"), { parked: increment(-1) }, { merge: true });
  await Promise.all(["arrival", "departure"].map((kind) => deleteDoc(doc(db, "movements", `${id}_${kind}`))));
}

async function removeFromFirestore(resource: "bookings" | "customers", id: string) {
  const db = staffDb();
  if (resource === "bookings") {
    await releaseBookingCounters(id).catch(() => undefined);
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
