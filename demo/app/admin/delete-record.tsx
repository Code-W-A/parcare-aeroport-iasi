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
  const paidOnline = Boolean(
    preview?.booking?.paymentNeedsReview || preview?.blockedBookings?.length,
  );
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
        <p>
          Ștergi definitiv {label}?
          {preview?.customer && (
            preview.bookingCount === 1 ? " Se șterge și rezervarea asociată."
              : preview.bookingCount ? ` Se șterg și cele ${preview.bookingCount} rezervări asociate.` : ""
          )}
          {preview?.customer?.hasMobileAccount && " Se șterge și contul din aplicația mobilă."}
          {paidOnline && " Plata online din Stripe nu se rambursează."}
          {preview?.resume && " Ștergerea începută se termină acum."}
        </p>
        {!preview && busy && <p role="status">Se verifică datele…</p>}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="button secondary" autoFocus disabled={busy} onClick={onClose}>Nu</button>
          <button type="button" className="button danger" disabled={busy}
            onClick={() => void run(async () => {
              const current = preview || await staffRequest<Preview>(path + "/deletion-preview");
              setPreview(current);
              let result = { done: false };
              while (!result.done) {
                result = await staffRequest<{ done: boolean }>(path + "/delete", "POST", {
                  token: current.token,
                  confirmation: "ȘTERGE",
                });
              }
              onDeleted();
            })}>{busy ? "Se șterge…" : "Da"}</button>
        </div>
      </div>
    </dialog>
  );
}
