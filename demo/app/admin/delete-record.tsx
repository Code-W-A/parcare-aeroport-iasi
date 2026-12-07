"use client";

import { useEffect, useId, useRef, useState } from "react";
import { staffRequest } from "../../lib/foundation";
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
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const blocked = preview?.blockedBookings || (preview?.booking?.paymentNeedsReview ? [preview.booking] : []);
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
      setError(failure instanceof Error ? failure.message : "Operațiunea nu a putut fi finalizată.");
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby={heading} onCancel={(event) => {
      event.preventDefault();
      if (!active.current) onClose();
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
        {blocked.length > 0 && (
          <div className="error" role="alert">
            Verifică plata online pentru aceste rezervări înainte de ștergere.
            <ul>{blocked.map((booking) => <li key={booking.code}>{booking.code} · {booking.licensePlate}</li>)}</ul>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        {preview && !blocked.length && (
          <label>Scrie ȘTERGE pentru confirmare
            <input value={value} onChange={(event) => setValue(event.target.value)} disabled={busy} autoComplete="off" />
          </label>
        )}
        <div className="actions">
          <button type="button" className="button secondary" autoFocus disabled={active.current} onClick={onClose}>Renunță</button>
          {(!preview || error || blocked.length > 0) && (
            <button type="button" className="button secondary" disabled={busy} onClick={() => void run(async () => {
              setValue("");
              setPreview(null);
              setPreview(await staffRequest<Preview>(path + "/deletion-preview"));
            })}>Verifică datele</button>
          )}
          {preview && !blocked.length && (
            <button type="button" className="button danger" disabled={busy || value !== "ȘTERGE"}
              onClick={() => void run(async () => {
                let result = { done: false };
                while (!result.done) {
                  result = await staffRequest<{ done: boolean }>(path + "/delete", "POST", {
                    token: preview.token, confirmation: value,
                  });
                }
                onDeleted();
              })}>{busy ? "Se șterge…" : "Șterge definitiv"}</button>
          )}
        </div>
      </div>
    </dialog>
  );
}
