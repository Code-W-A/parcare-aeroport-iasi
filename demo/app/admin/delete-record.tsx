"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import { useModal } from "./booking-dialog";
import { Trash2 } from "lucide-react";

type Resource = "bookings" | "customers";
type BookingSummary = { id: string; code: string; licensePlate: string; paymentNeedsReview: boolean };
type Preview = {
  token: string;
  resume?: boolean;
  booking?: BookingSummary;
  customer?: { name: string; hasMobileAccount: boolean };
  bookingCount?: number;
  blockedBookings?: BookingSummary[];
};

export function DeleteRecord({ resource, id, label, disabled, onDeleted, iconOnly = false }: {
  resource: Resource;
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

const message = (failure: unknown, fallback: string) =>
  failure instanceof Error && failure.message ? failure.message : fallback;

// Deletion runs on the server: it removes the record together with its movements, notifications,
// loyalty entries and (for a customer) every booking and the linked app account.
function DeleteDialog({ resource, id, label, onClose, onDeleted }: {
  resource: Resource;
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
  const [preview, setPreview] = useState<Preview | null>(null);

  const loadPreview = useCallback(async () => {
    setPreview(null);
    try {
      setPreview(await staffRequest<Preview>(`/admin/${resource}/${id}/deletion-preview`));
    } catch (failure) {
      setError(message(failure, "Nu am putut verifica ce se șterge. Reîncearcă."));
    }
  }, [resource, id]);
  useEffect(() => { void loadPreview(); }, [loadPreview]);

  async function remove() {
    if (active.current || !preview) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      // A customer with many bookings is deleted in batches; the server reports done: false until finished.
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = await staffRequest<{ done: boolean }>(`/admin/${resource}/${id}/delete`, "POST", { token: preview.token });
        if (result.done) return onDeleted();
      }
      throw new Error("Ștergerea continuă în fundal. Reîncarcă lista peste câteva minute.");
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) {
        setError(`${message(failure, "Datele s-au modificat.")} Am reîncărcat informațiile; verifică și confirmă din nou.`);
        await loadPreview();
      } else setError(message(failure, "Ștergerea nu a reușit."));
      active.current = false;
      setBusy(false);
    }
  }

  const paid = preview?.booking?.paymentNeedsReview ? [preview.booking] : preview?.blockedBookings || [];
  return (
    <dialog ref={dialog} aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      if (!active.current && !busy) onClose();
    }}>
      <div className="dialog-head"><h2 id={heading}>Ștergere definitivă</h2></div>
      <div className="dialog-body">
        <p>Ștergi definitiv {label}? Operațiunea nu poate fi anulată.</p>
        {!preview && !error && <p className="cache-note">Se verifică ce se șterge…</p>}
        {preview?.resume && <p className="notice">O ștergere începută anterior nu s-a terminat. Confirmă ca să fie finalizată.</p>}
        {resource === "customers" && preview && !preview.resume && (
          <ul className="cache-note">
            <li>{preview.bookingCount === 1 ? "1 rezervare" : `${preview.bookingCount ?? 0} rezervări`} ale clientului se șterg împreună cu fișa.</li>
            {preview.customer?.hasMobileAccount && <li>Se șterge și contul clientului din aplicația mobilă.</li>}
          </ul>
        )}
        {paid.length > 0 && (
          <p className="notice">
            {paid.length === 1 ? "O rezervare are" : `${paid.length} rezervări au`} plată online ({paid.map((b) => b.code).join(", ")}).
            Ștergerea nu face rambursarea; verifică plata în Stripe dacă e cazul.
          </p>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="button secondary" autoFocus disabled={busy} onClick={onClose}>Nu</button>
          <button type="button" className="button danger" disabled={busy || !preview} onClick={() => void remove()}>
            {busy ? "Se șterge…" : "Da"}
          </button>
        </div>
      </div>
    </dialog>
  );
}
