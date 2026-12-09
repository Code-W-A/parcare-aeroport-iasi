"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import { useModal } from "./booking-dialog";
import { Trash2 } from "lucide-react";

type BookingSummary = { code: string; licensePlate: string; paymentNeedsReview: boolean };
type Preview = {
  token: string;
  resume?: boolean;
  booking?: BookingSummary;
  customer?: { name: string; hasMobileAccount: boolean };
  bookingCount?: number;
  blockedBookings?: BookingSummary[];
};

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
        <DeleteDialog path={`/admin/${resource}/${id}`} label={label}
          onClose={() => setOpen(false)} onDeleted={onDeleted} />
      )}
    </>
  );
}

function DeleteDialog({ path, label, onClose, onDeleted }: {
  path: string; label: string; onClose: () => void; onDeleted: () => void;
}) {
  const dialog = useModal();
  const heading = useId();
  const active = useRef(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const paymentWarnings = preview?.blockedBookings || (preview?.booking?.paymentNeedsReview ? [preview.booking] : []);
  useEffect(() => {
    let active = true;
    setBusy(true);
    staffRequest<Preview>(path + "/deletion-preview")
      .then((result) => { if (active) setPreview(result); })
      .catch((failure) => { if (active) setError(failure.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [path]);

  async function run(task: () => Promise<void>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try {
      await task();
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) setPreview(null);
      setError(failure instanceof Error ? failure.message : "Operațiunea nu a putut fi finalizată.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      if (!active.current && !busy) onClose();
    }}>
      <div className="dialog-head"><h2 id={heading}>Ștergere definitivă</h2></div>
      <div className="dialog-body">
        <p>{label}</p>
        {!preview && busy && <p role="status">Se verifică datele…</p>}
        {preview?.resume && <p>Ștergerea a fost deja solicitată. Poți continua operațiunea.</p>}
        {preview?.customer && (
          <p>Se șterge fișa clientului.
            {preview.bookingCount === 1 ? " Se șterge și rezervarea asociată."
              : preview.bookingCount ? ` Se șterg și cele ${preview.bookingCount} de rezervări asociate.` : ""}
            {preview.customer.hasMobileAccount && " Se șterge și contul din aplicația mobilă."}</p>
        )}
        {paymentWarnings.length > 0 && (
          <div className="warning" role="status">
            {paymentWarnings.length === 1 ? "Această rezervare are o plată online în Stripe." : "Aceste rezervări au plată online în Stripe."}
            {" "}Ștergerea nu presupune rambursare. Dorești să ștergi?
            <ul>{paymentWarnings.map((booking) => <li key={booking.code}>{booking.code} · {booking.licensePlate}</li>)}</ul>
          </div>
        )}
        {error && <p className="error" role="alert">{error} Poți încerca din nou apăsând „Șterge”.</p>}
        <div className="actions">
          <button type="button" className="button secondary" autoFocus disabled={busy} onClick={onClose}>{paymentWarnings.length > 0 ? "Nu" : "Anulează"}</button>
          <button type="button" className="button danger" disabled={busy || (!preview && !error)}
            onClick={() => void run(async () => {
              if (!preview) {
                setPreview(await staffRequest<Preview>(path + "/deletion-preview"));
                return;
              }
              const current = preview;
              let result = { done: false };
              while (!result.done) {
                // Older backend deployments still require this field.
                result = await staffRequest<{ done: boolean }>(path + "/delete", "POST", {
                  token: current.token,
                  confirmation: "ȘTERGE",
                });
              }
              onDeleted();
            })}>{busy ? "Se procesează…" : paymentWarnings.length > 0 ? "Da" : "Șterge"}</button>
        </div>
      </div>
    </dialog>
  );
}
