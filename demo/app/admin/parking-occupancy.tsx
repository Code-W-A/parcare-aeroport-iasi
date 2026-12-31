"use client";

import { useEffect, useState } from "react";
import { CarFront, Gauge, RefreshCw, SquareParking } from "lucide-react";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import type { BookingRecord } from "../../lib/foundation-contracts";
import { plateKey } from "../../lib/license-plate";
import { localTime } from "./data";
import { DeleteRecord } from "./delete-record";

type OccupiedBooking = Pick<
  BookingRecord,
  "id" | "licensePlate" | "code" | "source" | "paymentStatus" | "arrivedAt" | "arrivalEstimated" | "departureEstimated"
> & { departureAt: string | null; arrivalAt?: string | null; bookingStatus?: BookingRecord["bookingStatus"] };
type Occupancy = {
  items: OccupiedBooking[];
  capacity: number | null;
  updatedAt: string;
  occupiedCount?: number;
};

const sourceLabels: Record<BookingRecord["source"], string> = {
  app: "Aplicație",
  manual: "Manuală",
  website: "Site",
};
const bookingLabels: Record<BookingRecord["bookingStatus"], string> = {
  requested: "Cerere nouă",
  pending_payment: "Plată online în curs",
  confirmed: "Confirmată",
  cancelled: "Anulată",
};
const dateTime = new Intl.DateTimeFormat("ro-RO", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Europe/Bucharest",
});
const updateTime = new Intl.DateTimeFormat("ro-RO", {
  dateStyle: "short",
  timeStyle: "medium",
  timeZone: "Europe/Bucharest",
});
const percent = new Intl.NumberFormat("ro-RO", {
  style: "percent",
  maximumFractionDigits: 1,
});
const dayOnly = new Intl.DateTimeFormat("ro-RO", { dateStyle: "short", timeZone: "Europe/Bucharest" });
/** The hour is shown only when it was agreed; site bookings have just the day. */
const scheduled = (value: string | null | undefined, estimated?: boolean) =>
  value && estimated ? <>{dayOnly.format(Date.parse(value))}<small>Oră neconfirmată</small></> : formatDate(value ?? null);
const formatDate = (value: string | null) => {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? dateTime.format(timestamp) : "—";
};

export function ParkingOccupancy({
  revision,
  onRefresh,
  onOpen,
  onAccessLost,
  paymentLabels,
  onDelete,
}: {
  revision: number;
  onRefresh: () => void;
  onOpen: (id: string) => void;
  onAccessLost: () => void;
  paymentLabels: Record<BookingRecord["paymentStatus"], string>;
  onDelete?: () => void;
}) {
  const [data, setData] = useState<Occupancy | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [mode, setMode] = useState<"current" | "forecast">("current");
  const [day, setDay] = useState(() => localTime().slice(0, 10));
  const today = localTime().slice(0, 10);

  useEffect(() => {
    let active = true;
    let pending = false;
    if (mode === "forecast" && (!day || day < localTime().slice(0, 10))) {
      setLoading(false);
      setError("Alege ziua curentă sau o dată viitoare.");
      return;
    }
    async function refresh() {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      setLoading(true);
      try {
        const path = mode === "current" ? "/admin/occupancy" : `/admin/occupancy-forecast?day=${encodeURIComponent(day)}`;
        const next = await staffRequest<Occupancy>(path);
        if (!active) return;
        setData(next);
        setError("");
      } catch (failure) {
        if (!active) return;
        if (failure instanceof ApiFailure && (failure.status === 401 || failure.status === 403)) {
          setData(null);
          setSearch("");
          setError("Accesul la ocuparea parcării nu mai este activ.");
          onAccessLost();
        } else {
          setError(mode === "current" ? "Ocuparea parcării nu a putut fi actualizată." : "Prognoza nu a putut fi actualizată.");
        }
      } finally {
        pending = false;
        if (active) setLoading(false);
      }
    }

    void refresh();
    const timer = mode === "current" ? window.setInterval(refresh, 15_000) : undefined;
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [revision, onAccessLost, mode, day]);

  const query = plateKey(search);
  const items = data?.items ?? [];
  const rows = query ? items.filter((row) => plateKey(row.licensePlate).includes(query)) : items;
  const occupied = mode === "forecast" ? data?.occupiedCount ?? 0 : items.length;
  const capacity = data?.capacity ?? null;

  return (
    <>
      <div className="occupancy-tabs" role="group" aria-label="Tip ocupare">
        <button type="button" className={`button ${mode === "current" ? "primary" : "secondary"}`} aria-pressed={mode === "current"}
          onClick={() => { if (mode !== "current") { setData(null); setError(""); setMode("current"); } }}>
          Ocupare curentă
        </button>
        <button type="button" className={`button ${mode === "forecast" ? "primary" : "secondary"}`} aria-pressed={mode === "forecast"}
          onClick={() => { if (mode !== "forecast") { setData(null); setError(""); setDay(localTime().slice(0, 10)); setMode("forecast"); } }}>
          Prognoză
        </button>
      </div>
      {mode === "forecast" && (
        <label className="occupancy-date">Data
          <input type="date" min={today} value={day} onChange={(event) => {
            setData(null);
            setError("");
            setDay(event.target.value);
          }} />
        </label>
      )}
      <div className="occupancy-toolbar">
        <button type="button" className="button secondary" onClick={onRefresh} disabled={loading}>
          <RefreshCw size={17} aria-hidden="true" />
          Reîncarcă
        </button>
        {data && (
          <p className="muted">
            Ultima actualizare <time dateTime={data.updatedAt}>{updateTime.format(new Date(data.updatedAt))}</time>
          </p>
        )}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {!data && !error && <p role="status">Se încarcă {mode === "forecast" ? "forecastul" : "ocuparea parcării"}…</p>}
      {data && (
        <>
          <div className="metrics" role="group" aria-label={mode === "forecast" ? "Ocupare estimată" : "Ocupare curentă"}>
            <div className="panel metric">
              <span className="metric-icon green"><CarFront size={20} aria-hidden="true" /></span>
              <div>
                <span>{mode === "forecast" ? "Ocupare maximă simultană" : "Mașini în parcare"}</span>
                <strong>{capacity === null ? occupied : `${occupied} / ${capacity}`}</strong>
              </div>
            </div>
            <div className="panel metric">
              <span className="metric-icon blue"><Gauge size={20} aria-hidden="true" /></span>
              <div>
                <span>Grad de ocupare</span>
                <strong>{capacity === null ? "—" : percent.format(occupied / capacity)}</strong>
              </div>
            </div>
            <div className="panel metric">
              <span className="metric-icon violet"><SquareParking size={20} aria-hidden="true" /></span>
              <div>
                <span>{mode === "forecast" ? "Locuri libere minime" : "Locuri libere"}</span>
                <strong>{capacity === null ? "—" : Math.max(0, capacity - occupied)}</strong>
              </div>
            </div>
          </div>
          {capacity === null && <p className="muted">Capacitate neconfigurată.</p>}
          <section className="panel" aria-labelledby="occupancy-list-title">
            <div className="panel-heading">
              <h2 id="occupancy-list-title">{mode === "forecast" ? "Rezervări în ziua selectată" : "Mașini prezente"}</h2>
              <span className="muted">Afișate {rows.length} din {items.length}</span>
            </div>
            <div className="filters">
              <label>
                Număr de înmatriculare
                <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
              </label>
            </div>
            {rows.length > 0 ? (
              <div className="table-wrap occupancy-table" tabIndex={0} role="region" aria-labelledby="occupancy-list-title">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Număr de înmatriculare</th>
                      <th scope="col">Rezervare</th>
                      <th scope="col">Sursă</th>
                      <th scope="col">Plată</th>
                      {mode === "forecast" && <th scope="col">Stare rezervare</th>}
                      <th scope="col">{mode === "forecast" ? "Sosire programată" : "Sosire efectivă"}</th>
                      <th scope="col">Plecare programată</th>
                      {onDelete && <th scope="col" className="booking-action">Acțiuni</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <strong>{row.licensePlate || "—"}</strong>
                          <small>
                            <button type="button" className="text-button" onClick={() => onOpen(row.id)}>
                              Deschide rezervarea
                            </button>
                          </small>
                        </td>
                        <td>{row.code || "—"}</td>
                        <td>{sourceLabels[row.source] ?? "—"}</td>
                        <td>{paymentLabels[row.paymentStatus] ?? "—"}</td>
                        {mode === "forecast" && <td>{row.bookingStatus ? bookingLabels[row.bookingStatus] : "—"}</td>}
                        <td>{mode === "forecast" ? scheduled(row.arrivalAt, row.arrivalEstimated) : formatDate(row.arrivedAt)}</td>
                        <td>{scheduled(row.departureAt, row.departureEstimated)}</td>
                        {onDelete && <td className="booking-action"><DeleteRecord resource="bookings" id={row.id}
                          label={`${row.code} · ${row.licensePlate}`} disabled={false} onDeleted={onDelete} iconOnly /></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="empty">
                {items.length ? "Nicio mașină nu corespunde căutării." : mode === "forecast" ? "Nicio rezervare pentru această zi." : "Nicio mașină în parcare."}
              </p>
            )}
          </section>
        </>
      )}
    </>
  );
}
