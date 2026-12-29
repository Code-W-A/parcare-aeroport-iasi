"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { invalidateAdmin } from "../../lib/admin-cache";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import { searchHint } from "./data";
import type { CustomerProfileInput, LoyaltyRecord, Page } from "../../lib/foundation-contracts";
import { useModal } from "./booking-dialog";

import { CustomerProfileForm } from "./customer-profile-form";

export function CustomerPicker({
  mode,
  onClose,
  onSelect,
  onRegister,
}: {
  mode: "search" | "new";
  onClose: () => void;
  onSelect: (customer: LoyaltyRecord) => void;
  onRegister: (input: CustomerProfileInput) => Promise<{ customer: LoyaltyRecord; created: boolean }>;
}) {
  const dialog = useModal();
  const [adding, setAdding] = useState(mode === "new");
  const [query, setQuery] = useState("");
  const [registered, setRegistered] = useState<LoyaltyRecord | null>(null);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function register(input: CustomerProfileInput) {
    if (saving) return;
    setSaving(true);
    setError("");
    // Without an email, the phone finds the client again.
    const term = input.email.trim().toLowerCase() || input.phone;
    try {
      const { customer, created } = await onRegister(input);
      if (created) invalidateAdmin(["/admin/customers"]);
      setRegistered(customer);
      setFeedback(created ? "Clientul a fost salvat." : "Există deja o fișă pentru acest client.");
      setQuery(customer.email || term);
      setAdding(false);
    } catch (e) {
      const field = e instanceof ApiFailure && Object.values(e.fields || {})[0];
      setError(field || (e instanceof Error ? e.message : "Clientul nu a putut fi salvat."));
      if (e instanceof ApiFailure && e.status === 409) {
        setRegistered(null);
        setFeedback("");
        setQuery(term);
        setAdding(false);
      }
    } finally {
      setSaving(false);
    }
  }

  const normalizedQuery = query.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]/g, "");
  const hint = searchHint(query);
  const search = hint ? "" : normalizedQuery.slice(0, 24);

  return (
    <dialog
      ref={dialog}
      className="customer-picker customer-picker-directory"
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
          <CustomerProfileForm busy={saving} onSave={register} onBack={() => {
            setError("");
            setAdding(false);
          }} />
        ) : (
          <div className="customer-picker-form">
            <label>
              Caută client
              <input autoFocus data-autofocus placeholder="Nume, telefon sau email" autoComplete="off" value={query} onChange={(event) => {
                setQuery(event.target.value);
                setRegistered(null);
                setFeedback("");
                setError("");
              }} />
            </label>
            {feedback && <p role="status">{feedback}</p>}
            {registered ? (
              <CustomerResult customer={registered} onSelect={onSelect} />
            ) : hint ? (
              <p className="empty">{hint}</p>
            ) : (
              <CustomerResults key={search} query={search} onSelect={onSelect} />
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
        const params = new URLSearchParams({ limit: "20" });
        if (query) params.set("search", query);
        if (cursor) params.set("cursor", cursor);
        const response = await staffRequest<Page<LoyaltyRecord>>(`/admin/customer-lookup?${params}`);
        if (!active) return;
        setPage(response);
        setRows((old) => {
          if (!cursor) return response.items;
          const seen = new Set(old.map((customer) => customer.id));
          return [...old, ...response.items.filter((customer) => !seen.has(customer.id))];
        });
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "Căutarea nu a reușit.");
      } finally {
        if (active) setLoading(false);
      }
    }, query && !cursor && !retry ? 250 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [cursor, query, retry]);

  return (
    <div className="customer-picker-form customer-picker-results" aria-busy={loading}>
      {rows.map((customer) => <CustomerResult key={customer.id} customer={customer} onSelect={onSelect} />)}
      {loading && <p role="status">{query ? "Se caută clienți…" : "Se încarcă lista de clienți…"}</p>}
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
