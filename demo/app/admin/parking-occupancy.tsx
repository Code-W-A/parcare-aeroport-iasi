"use client";

import { useEffect, useState } from "react";
import { CarFront, Gauge, RefreshCw, SquareParking } from "lucide-react";
import { ApiFailure, staffRequest } from "../../lib/foundation";
import type { BookingRecord } from "../../lib/foundation-contracts";
import { plateKey } from "../../lib/license-plate";

type OccupiedBooking = Pick<
  BookingRecord,
  "id" | "licensePlate" | "code" | "source" | "paymentStatus" | "arrivedAt"
> & { departureAt: string | null };
type Occupancy = {
  items: OccupiedBooking[];
  capacity: number | null;
  updatedAt: string;
};

const sourceLabels: Record<BookingRecord["source"], string> = {
  app: "Aplicație",
  manual: "Manuală",
  website: "Site",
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
}: {
  revision: number;
  onRefresh: () => void;
  onOpen: (id: string) => void;
  onAccessLost: () => void;
  paymentLabels: Record<BookingRecord["paymentStatus"], string>;
}) {
  const [data, setData] = useState<Occupancy | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");

  useEffect(() => {
    let active = true;
    let pending = false;
    async function refresh() {
      if (pending || document.visibilityState !== "visible") return;
      pending = true;
      setLoading(true);
      try {
        const next = await staffRequest<Occupancy>("/admin/occupancy");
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
          setError("Ocuparea parcării nu a putut fi actualizată.");
        }
      } finally {
        pending = false;
        if (active) setLoading(false);
      }
    }

    void refresh();
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [revision, onAccessLost]);

  const query = plateKey(search);
  const items = data?.items ?? [];
  const rows = query ? items.filter((row) => plateKey(row.licensePlate).includes(query)) : items;
  const occupied = items.length;
  const capacity = data?.capacity ?? null;

  return (
    <>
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
      {!data && !error && <p role="status">Se încarcă ocuparea parcării…</p>}
      {data && (
        <>
          <div className="metrics" role="group" aria-label="Ocupare curentă">
            <div className="panel metric">
              <span className="metric-icon green"><CarFront size={20} aria-hidden="true" /></span>
              <div>
                <span>Mașini în parcare</span>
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
                <span>Locuri libere</span>
                <strong>{capacity === null ? "—" : Math.max(0, capacity - occupied)}</strong>
              </div>
            </div>
          </div>
          {capacity === null && <p className="muted">Capacitate neconfigurată.</p>}
          <section className="panel" aria-labelledby="occupancy-list-title">
            <div className="panel-heading">
              <h2 id="occupancy-list-title">Mașini prezente</h2>
              <span className="muted">Afișate {rows.length} din {occupied}</span>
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
                      <th scope="col">Sosire efectivă</th>
                      <th scope="col">Plecare programată</th>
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
                        <td>{formatDate(row.arrivedAt)}</td>
                        <td>{formatDate(row.departureAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="empty">
                {occupied ? "Nicio mașină nu corespunde căutării." : "Nicio mașină în parcare."}
              </p>
            )}
          </section>
        </>
      )}
    </>
  );
}
