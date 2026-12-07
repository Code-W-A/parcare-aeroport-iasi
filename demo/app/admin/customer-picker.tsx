"use client";

import { useEffect, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { invalidateAdmin } from "../../lib/admin-cache";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import type { LoyaltyRecord, Page } from "../../lib/foundation-contracts";
import { useModal } from "./booking-dialog";

type CustomerInput = Pick<LoyaltyRecord, "name" | "phone" | "email">;

export function CustomerPicker({
  mode,
  onClose,
  onSelect,
  onRegister,
}: {
  mode: "search" | "new";
  onClose: () => void;
  onSelect: (customer: LoyaltyRecord) => void;
  onRegister: (input: CustomerInput) => Promise<{ customer: LoyaltyRecord; created: boolean }>;
}) {
  const dialog = useModal();
  const [adding, setAdding] = useState(mode === "new");
  const [query, setQuery] = useState("");
  const [input, setInput] = useState<CustomerInput>({ name: "", phone: "", email: "" });
  const [registered, setRegistered] = useState<LoyaltyRecord | null>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    const email = input.email.trim().toLowerCase();
    try {
      const { customer, created } = await onRegister({
        name: input.name.trim(), phone: input.phone.trim(), email,
      });
      if (created) invalidateAdmin(["/admin/customers"]);
      setRegistered(customer);
      setFeedback(created ? "Clientul a fost salvat." : "Există deja o fișă pentru acest client.");
      setQuery(customer.email || email);
      setAdding(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Clientul nu a putut fi salvat.");
      if (e instanceof ApiFailure && e.status === 409) {
        setRegistered(null);
        setFeedback("");
        setQuery(email);
        setAdding(false);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="customer-picker"
      aria-labelledby="customer-picker-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onClose();
      }}
    >
      <div className="dialog-head">
        <h2 id="customer-picker-title">{adding ? "Adaugă client nou" : "Selectează client existent"}</h2>
        <button type="button" className="icon-button" aria-label="Închide" disabled={saving} onClick={onClose}>
          <X size={20} />
        </button>
      </div>
      <div className="dialog-body">
        {error && <p className="notice" role="alert">{error}</p>}
        {adding ? (
          <form className="customer-picker-form" onSubmit={(event) => void register(event)}>
            <label>
              Nume complet
              <input autoFocus required minLength={3} maxLength={100} value={input.name} disabled={saving}
                onChange={(event) => setInput({ ...input, name: event.target.value })} />
            </label>
            <label>
              Telefon
              <input type="tel" required minLength={9} maxLength={32} value={input.phone} disabled={saving}
                onChange={(event) => setInput({ ...input, phone: event.target.value })} />
            </label>
            <label>
              Email
              <input type="email" required maxLength={254} value={input.email} disabled={saving}
                onChange={(event) => setInput({ ...input, email: event.target.value })} />
            </label>
            <div className="actions">
              <button className="button primary" disabled={saving}>{saving ? "Se salvează…" : "Salvează clientul"}</button>
              <button className="button secondary" type="button" disabled={saving} onClick={() => {
                setError("");
                setAdding(false);
              }}>Înapoi la căutare</button>
            </div>
          </form>
        ) : (
          <div className="customer-picker-form">
            <label>
              Caută client
              <input autoFocus placeholder="Nume, telefon sau email" autoComplete="off" value={query} onChange={(event) => {
                setQuery(event.target.value);
                setRegistered(null);
                setFeedback("");
                setError("");
              }} />
            </label>
            {feedback && <p role="status">{feedback}</p>}
            {registered ? (
              <CustomerResult customer={registered} onSelect={onSelect} />
            ) : query.trim().length >= 2 ? (
              <CustomerResults key={query.trim()} query={query.trim()} onSelect={onSelect} />
            ) : (
              <p className="cache-note">Introdu cel puțin două caractere.</p>
            )}
            <div className="actions">
              <button className="button secondary" type="button" onClick={() => {
                setError("");
                setAdding(true);
              }}>Adaugă client nou</button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}

function CustomerResult({ customer, onSelect }: {
  customer: LoyaltyRecord;
  onSelect: (customer: LoyaltyRecord) => void;
}) {
  return (
    <div className="customer-picker-result">
      <div>
        <strong>{customer.name || "Client fără nume"}</strong>
        <small>{[customer.phone, customer.email, customer.ownerUid && "Cont Expo"].filter(Boolean).join(" · ")}</small>
      </div>
      <button className="button secondary" type="button" onClick={() => onSelect(customer)}>
        Selectează
      </button>
    </div>
  );
}

function CustomerResults({ query, onSelect }: {
  query: string;
  onSelect: (customer: LoyaltyRecord) => void;
}) {
  const [page, setPage] = useState<Page<LoyaltyRecord> | null>(null);
  const [rows, setRows] = useState<LoyaltyRecord[]>([]);
  const [cursor, setCursor] = useState("");
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ search: query, limit: "10" });
        if (cursor) params.set("cursor", cursor);
        const response = await staffRequest<Page<LoyaltyRecord>>(`/admin/customer-lookup?${params}`);
        if (!active) return;
        setPage(response);
        setRows((old) => cursor ? [...old, ...response.items] : response.items);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "Căutarea nu a reușit.");
      } finally {
        if (active) setLoading(false);
      }
    }, cursor ? 0 : 250);
    return () => { active = false; clearTimeout(timer); };
  }, [cursor, query, retry]);

  return (
    <div className="customer-picker-form" aria-busy={loading}>
      {rows.map((customer) => <CustomerResult key={customer.id} customer={customer} onSelect={onSelect} />)}
      {loading && <p role="status">Se caută clienți…</p>}
      {error && (
        <div className="actions">
          <p role="alert">{error}</p>
          <button type="button" className="button secondary" onClick={() => {
            setError("");
            setLoading(true);
            setRetry((old) => old + 1);
          }}>Reîncearcă</button>
        </div>
      )}
      {!loading && !error && rows.length === 0 && <p role="status">Niciun client găsit.</p>}
      {!loading && !error && page?.nextCursor && (
        <button type="button" className="button secondary" onClick={() => {
          setLoading(true);
          setCursor(page.nextCursor!);
        }}>Încarcă mai multe rezultate</button>
      )}
    </div>
  );
}
