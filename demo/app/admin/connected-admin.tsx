"use client";
import { formatPlate, plateInput, validPlate, plateError } from "../../lib/license-plate";
import {
  CustomerDetailsForm,
  CustomerDetailsReadOnly,
} from "./customer-details";
import { emptyDetails, detailErrors, staffOptionalFields } from "../../lib/booking-details";
import { EditCustomerProfile } from "./customer-profile-form";
import { loadCustomerProfileForEdit } from "./client-prefill";
import { CustomerPicker } from "./customer-picker";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FocusEvent } from "react";
import { Activity, Bell, Building2, CalendarDays, CarFront, Check, CreditCard, LogOut, Menu, Pencil, Plus, RefreshCw, Trash2, UserRound, UserRoundPlus, UserRoundSearch, X } from "lucide-react";
import {
  clearAdminCache,
  invalidateAdmin,
  useAdminResource,
} from "../../lib/admin-cache";
import {
  useOperations,
  useStaffInbox,
  useStaffNotifications,
} from "../../lib/admin-live";
import { ApiFailure, exportCsv, staffRequest } from "../../lib/foundation";
import type {
  AuditRecord,
  BookingConfig,
  BookingInput,
  BookingRecord,
  CustomerProfile,
  LoyaltyRecord,
  Page,
  SavedCar,
  ReportMovement,
  StaffSession,
} from "../../lib/foundation-contracts";
import { isEstimated, lateAfter, shownTime, type StayKind } from "../../lib/stay-times";
import { currency, localTime, searchHint, shiftDay } from "./data";
import { useModal } from "./booking-dialog";
import { useToast } from "./toast";
import { ParkingOccupancy } from "./parking-occupancy";
import { useConfirmation } from "./confirmation";
import { MobileUpdateSettings } from "./mobile-update-settings";
import { TariffSettings } from "./tariff-settings";
import { DeleteRecord } from "./delete-record";
function adminNumberInput(
  value: number | undefined,
  onChange: (next: number | undefined) => void,
) {
  return {
    value: value === undefined ? "" : String(value),
    onFocus: (event: FocusEvent<HTMLInputElement>) => event.target.select(),
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const raw = event.target.value;
      if (raw === "") onChange(undefined);
      else {
        const next = Number(raw);
        if (!Number.isNaN(next)) onChange(next);
      }
    },
  };
}

const sections = [
  ["today", "Azi"],
  ["bookings", "Rezervări"],
  ["occupancy", "Ocupare"],
  ["clients", "Clienți"],
  ["reports", "Rapoarte"],
  ["loyalty", "Fidelizare"],
  ["alerts", "Alerte"],
  ["settings", "Setări"],
] as const;
const bookingLabels = {
  requested: "Cerere nouă",
  pending_payment: "Plată online în curs",
  confirmed: "Confirmată",
  cancelled: "Anulată",
};
const movementLabels = {
  waiting: "Programată",
  parked: "În parcare",
  departed: "Plecat",
};
const paymentLabels = {
  unpaid: "Neachitat",
  paid_at_site: "Achitat la locație",
  paid_online: "Achitat online",
};
const cancellationLabels = {
  pending: "în așteptare",
  approved: "aprobată",
  rejected: "respinsă",
};
const activityLabels: Record<string, string> = {
  request: "Cerere de rezervare",
  create: "Rezervare creată",
  confirm: "Rezervare confirmată",
  edit: "Rezervare modificată",
  "guest-edit": "Modificare de către client",
  arrive: "Sosire confirmată",
  depart: "Plecare confirmată",
  "payment-at-site": "Plată înregistrată la locație",
  "payment-online": "Plată online înregistrată",
  "online-payment": "Plată online înregistrată",
  "online-expired": "Plată online expirată",
  "cancellation-request": "Cerere de anulare",
  "reject-cancellation": "Cerere de anulare respinsă",
  cancel: "Rezervare anulată",
};
const label = (b: BookingRecord) =>
  b.cancellationRequest?.status === "pending"
    ? "Anulare solicitată"
    : b.bookingStatus === "confirmed"
      ? movementLabels[b.movementStatus]
      : bookingLabels[b.bookingStatus];
const when = (s: string | null) => (s ? s.replace("T", " · ") : "—");
const stayWhen = (b: BookingRecord, kind: StayKind) => when(shownTime(b, kind));
/** What the operator needs next to a day without an agreed hour. */
const hourNote = (b: BookingRecord, kind: StayKind) => {
  if (!isEstimated(b, kind)) return "";
  const flight = kind === "arrival" ? b.flightHours?.takeoff : b.flightHours?.landing;
  return ["Oră neconfirmată", flight && `${kind === "arrival" ? "Decolare" : "Aterizare"} ${flight}`].filter(Boolean).join(" · ");
};
const confirmedCount = (n: number) => (n === 1 ? "1 rezervare confirmată" : `${n} rezervări confirmate`);
const savedMessages: Record<string, string> = {
  create: "Rezervarea a fost creată.",
  edit: "Rezervarea a fost salvată.",
  confirm: "Rezervarea a fost confirmată.",
  arrive: "Sosirea a fost confirmată.",
  depart: "Plecarea a fost confirmată.",
  "payment-at-site": "Plata a fost înregistrată.",
  cancel: "Rezervarea a fost anulată.",
  "reject-cancellation": "Cererea de anulare a fost respinsă.",
};
const queryString = (params: Record<string, string>) =>
  new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
function useCommand() {
  const keys = useRef(new Map<string, string>());
  return async <T,>(path: string, body: unknown, method = "POST") => {
    const fingerprint = JSON.stringify([path, body]);
    let key = keys.current.get(fingerprint);
    if (!key) {
      key = crypto.randomUUID();
      keys.current.set(fingerprint, key);
    }
    return staffRequest<T>(path, method, body, key);
  };
}
export function ConnectedAdmin({
  session,
  onLogout,
  onVerify,
}: {
  session: StaffSession;
  onLogout: () => Promise<void>;
  onVerify: () => Promise<void>;
}) {
  const confirmAction = useConfirmation();
  const [section, setSection] = useState("today"),
    [menu, setMenu] = useState(false),
    [now, setNow] = useState(() => localTime()),
    [selection, setSelection] = useState<BookingRecord | "new" | null>(null),
    [preset, setPreset] = useState<LoyaltyRecord | null>(null);
  const [occupancyRevision, setOccupancyRevision] = useState(0);
  const refreshOccupancy = () => setOccupancyRevision((revision) => revision + 1);
  const handleOccupancyAccessLoss = useCallback(() => {
    setSelection(null);
    void onVerify();
  }, [onVerify]);
  const toast = useToast(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [search, setSearch] = useState(""),
    [debounced, setDebounced] = useState(""),
    [filters, setFilters] = useState({
      status: "",
      payment: "",
      source: "",
      from: "",
      to: "",
    }),
    [cursor, setCursor] = useState(""),
    [pages, setPages] = useState<BookingRecord[]>([]);
  const [range, setRange] = useState({
      from: now.slice(0, 10),
      to: now.slice(0, 10),
      kind: "",
    }),
    [reportCursor, setReportCursor] = useState(""),
    [reportPages, setReportPages] = useState<ReportMovement[]>([]);
  const [clientSearch, setClientSearch] = useState(""),
    [clientQuery, setClientQuery] = useState("");
  const [clientCursor, setClientCursor] = useState(""),
    [clientPages, setClientPages] = useState<LoyaltyRecord[]>([]),
    [clientRecord, setClientRecord] = useState<LoyaltyRecord | null>(null),
    [addClient, setAddClient] = useState(false);
  const [customerSearch, setCustomerSearch] = useState(""),
    [customerQuery, setCustomerQuery] = useState("");
  const [customerCursor, setCustomerCursor] = useState(""),
    [customerPages, setCustomerPages] = useState<LoyaltyRecord[]>([]),
    [customer, setCustomer] = useState<LoyaltyRecord | null>(null);
  const day = now.slice(0, 10),
    live = useOperations(section === "today" || section === "alerts", day),
    notifications = useStaffNotifications(),
    command = useCommand();
  useEffect(() => {
    if (notifications.denied || live.error === "Accesul nu mai este activ.")
      void onVerify();
  }, [notifications.denied, live.error, onVerify]);
  useEffect(() => {
    const timer = setInterval(() => setNow(localTime()), 30_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (debounced === search.trim()) return;
    const t = setTimeout(() => {
      setCursor("");
      setDebounced(search.trim());
    }, 350);
    return () => clearTimeout(t);
  }, [debounced, search]);
  const filterKey = queryString({ ...filters, search: debounced });
  function changeFilters(next: typeof filters) {
    setCursor("");
    setFilters(next);
  }
  useEffect(() => {
    setPages([]);
  }, [filterKey]);
  const bookings = useAdminResource<Page<BookingRecord>>(
    section === "bookings"
      ? `/admin/bookings/search?${filterKey}&cursor=${encodeURIComponent(cursor)}`
      : null,
  );
  useEffect(() => {
    if (bookings.data)
      setPages((old) =>
        cursor ? merge(old, bookings.data!.items) : bookings.data!.items,
      );
  }, [bookings.data, cursor]);
  const reportKey = queryString(range);
  function changeRange(next: typeof range) {
    setReportCursor("");
    setRange(next);
  }
  useEffect(() => {
    setReportPages([]);
  }, [reportKey]);
  const report = useAdminResource<Page<ReportMovement>>(
    section === "reports"
      ? `/admin/reports?${reportKey}&cursor=${encodeURIComponent(reportCursor)}`
      : null,
    120_000,
  );
  useEffect(() => {
    if (report.data)
      setReportPages((old) =>
        reportCursor ? merge(old, report.data!.items) : report.data!.items,
      );
  }, [report.data, reportCursor]);
  useEffect(() => {
    if (clientQuery === clientSearch.trim()) return;
    const t = setTimeout(() => {
      setClientQuery(clientSearch.trim());
      setClientCursor("");
      setClientPages([]);
    }, 350);
    return () => clearTimeout(t);
  }, [clientQuery, clientSearch]);
  const directory = useAdminResource<Page<LoyaltyRecord>>(
    section === "clients" && !searchHint(clientQuery)
      ? `/admin/customers?directory=true&search=${encodeURIComponent(clientQuery)}&cursor=${encodeURIComponent(clientCursor)}`
      : null,
  );
  useEffect(() => {
    if (directory.data)
      setClientPages((old) =>
        clientCursor
          ? merge(old, directory.data!.items)
          : directory.data!.items,
      );
  }, [directory.data, clientCursor]);
  useEffect(() => {
    if (customerQuery === customerSearch.trim()) return;
    const t = setTimeout(() => {
      setCustomerQuery(customerSearch.trim());
      setCustomerCursor("");
      setCustomerPages([]);
    }, 350);
    return () => clearTimeout(t);
  }, [customerQuery, customerSearch]);
  const customers = useAdminResource<Page<LoyaltyRecord>>(
    section === "loyalty" && !searchHint(customerQuery)
      ? `/admin/customers?search=${encodeURIComponent(customerQuery)}&cursor=${encodeURIComponent(customerCursor)}`
      : null,
  );
  useEffect(() => {
    if (customers.data)
      setCustomerPages((old) =>
        customerCursor
          ? merge(old, customers.data!.items)
          : customers.data!.items,
      );
  }, [customers.data, customerCursor]);
  const loyaltyConfig = useAdminResource<{ config: BookingConfig }>(
    section === "loyalty" ? "/config" : null,
    900_000,
  );
  const freeDayProgram = loyaltyConfig.data?.config.loyaltyVersion === 2;
  const messages = useStaffInbox(section === "alerts");
  const [operationalPages, setOperationalPages] = useState<
      Record<string, BookingRecord[]>
    >({}),
    [operationCursors, setOperationCursors] = useState<
      Record<string, string | null>
    >({});
  useEffect(() => {
    setOperationalPages({});
    setOperationCursors({});
  }, [day]);
  async function moreOperations(kind: string) {
    await run(async () => {
      const fetchPage = (cursor: string) => staffRequest<Page<BookingRecord>>(
        `/admin/operations?${queryString({ kind, day, cursor })}`,
      );
      const visible = new Set(live.rows[kind].map((booking) => booking.id));
      let data = await fetchPage(operationCursors[kind] || "");
      let extra = data.items.filter((booking) => !visible.has(booking.id));
      if (!extra.length && data.nextCursor) {
        data = await fetchPage(data.nextCursor);
        extra = data.items.filter((booking) => !visible.has(booking.id));
      }
      setOperationalPages((old) => ({
        ...old,
        [kind]: merge(old[kind] || [], extra),
      }));
      setOperationCursors((old) => ({ ...old, [kind]: data.nextCursor }));
    });
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Operațiunea nu a reușit.");
    } finally {
      setBusy(false);
    }
  }
  function updateOperationalBooking(booking: BookingRecord) {
    setOperationalPages((old) =>
      Object.fromEntries(
        Object.entries(old).map(([kind, rows]) => [
          kind,
          rows.map((item) => (item.id === booking.id ? booking : item)),
        ]),
      ),
    );
  }
  async function mutate(b: BookingRecord, action: string, reason = "") {
    const title = action === "arrive" ? "Confirmă sosirea?" : "Confirmă plecarea?";
    if (!await confirmAction(title, `${b.code} · ${b.licensePlate} · ${b.name}`)) return;
    const result = await command<{ booking: BookingRecord }>(
      `/admin/bookings/${b.id}/${action}`,
      { expectedRevision: b.revision, reason },
    );
    setSelection((current) =>
      current && current !== "new" && current.id === b.id
        ? result.booking
        : current,
    );
    setPages((old) =>
      old.map((item) => (item.id === b.id ? result.booking : item)),
    );
    updateOperationalBooking(result.booking);
    toast.show("Operațiunea a fost salvată.");
    invalidateAdmin(["/admin/bookings", "/admin/customers", "/admin/reports"]);
  }
  function bookFor(client: LoyaltyRecord) {
    setPreset(client);
    setClientRecord(null);
    setCustomer(null);
    setSelection("new");
  }
  function afterDeletion(message: string) {
    setSelection(null);
    setPreset(null);
    setCustomer(null);
    setClientRecord(null);
    setCursor("");
    setCustomerCursor("");
    setClientCursor("");
    setReportCursor("");
    setPages([]);
    setCustomerPages([]);
    setClientPages([]);
    setReportPages([]);
    setOperationalPages({});
    setOperationCursors({});
    refreshOccupancy();
    clearAdminCache();
    toast.show(message);
  }
  async function open(id: string) {
    await run(async () => {
      const result = await staffRequest<{ booking: BookingRecord }>(
        `/admin/bookings/${id}`,
      );
      setSelection(result.booking);
    });
  }
  const activeError =
    error ||
    live.error ||
    (section === "bookings"
      ? bookings.error
      : section === "reports"
        ? report.error
        : section === "clients"
          ? directory.error
          : section === "loyalty"
          ? customers.error || loyaltyConfig.error
          : section === "alerts"
            ? messages.error
            : "");
  function navigate(key: string) {
    setSection(key);
    setMenu(false);
    setError("");
  }
  return (
    <div className="shell">
      {menu && (
        <button
          className="scrim"
          aria-label="Închide meniul"
          onClick={() => setMenu(false)}
        />
      )}
      <aside className={`sidebar ${menu ? "open" : ""}`}>
        <div className="brand">
          <span className="brand-icon">
            <img
              src="/brand-logo.png"
              alt="Parcare Aeroport Iași"
              width={40}
              height={40}
            />
          </span>
          <strong>Parcare Aeroport Iași</strong>
          <button
            className="icon-button mobile-only"
            aria-label="Închide meniul"
            onClick={() => setMenu(false)}
          >
            <X />
          </button>
        </div>
        <nav aria-label="Panou de administrare">
          {sections
            .filter(([key]) => key !== "settings" || session.role === "admin")
            .map(([key, title]) => (
              <button
                key={key}
                aria-current={section === key ? "page" : undefined}
                onClick={() => navigate(key)}
              >
                {title}
                {key === "alerts" && notifications.unread > 0 && (
                  <span className="nav-count">{notifications.unread}</span>
                )}
              </button>
            ))}
        </nav>
        <div className="account">
          <strong>
            {session.role === "admin" ? "Administrator" : "Operator"}
          </strong>
          <small>{session.email}</small>
          <button
            className="account-logout"
            aria-label="Deconectare"
            onClick={() =>
              void run(async () => {
                clearAdminCache();
                await onLogout();
              })
            }
          >
            <LogOut size={16} aria-hidden="true" />
            Deconectare
          </button>
        </div>
      </aside>
      <div className="workspace">
        <header className="topbar connected-topbar">
          <button
            className="icon-button mobile-only"
            aria-label="Deschide meniul"
            onClick={() => setMenu(true)}
          >
            <Menu />
          </button>
          <span>{day} · Europe/Bucharest</span>
          <span className="demo-label">
            Acces activ ·{" "}
            {session.role === "admin" ? "Administrator" : "Operator"}
          </span>
          <button
            className="icon-button"
            aria-label={`Notificări, ${notifications.unread} necitite`}
            onClick={() => navigate("alerts")}
          >
            <Bell />
            {notifications.unread || ""}
          </button>
        </header>
        <main className="content">
          <div className="page-title">
            <div>
              <h1>{sections.find(([key]) => key === section)?.[1]}</h1>
              <p>
                {section === "today"
                  ? "Sosiri, plecări și restanțe. Confirmările sunt înregistrate de personal."
                  : section === "occupancy"
                    ? "Ocuparea curentă și estimarea rezervărilor pentru o zi."
                    : "Date salvate în evidența parcării."}
              </p>
            </div>
            {["today", "bookings"].includes(section) && (
              <button
                className="button primary"
                onClick={() => {
                  setPreset(null);
                  setSelection("new");
                }}
              >
                <Plus size={18} />
                Rezervare nouă
              </button>
            )}
            {section === "clients" && (
              <button className="button primary" onClick={() => setAddClient(true)}>
                <Plus size={18} />
                Client nou
              </button>
            )}
          </div>
          {activeError && (
            <p className="error" role="alert">
              {activeError}
            </p>
          )}
          {section === "occupancy" && (
            <ParkingOccupancy
              revision={occupancyRevision}
              onDelete={session.role === "admin" ? () => afterDeletion("Rezervarea a fost ștearsă definitiv.") : undefined}
              onRefresh={refreshOccupancy}
              onOpen={open}
              onAccessLost={handleOccupancyAccessLoss}
              paymentLabels={paymentLabels}
            />
          )}
          {(section === "today" || section === "alerts") && (
            <>
              {section === "today" && (
                <div className="metrics">
                  {[
                    ["Sosiri azi", live.stats.arrivals],
                    ["Plecări azi", live.stats.departures],
                    ["Mașini în parcare", live.stats.parked],
                  ].map(([title, count]) => (
                    <div className="panel metric" key={title}>
                      <div>
                        <span>{title}</span>
                        <strong>{count}</strong>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {!live.ready && <p>Se încarcă programul…</p>}
              <div className="columns">
                {(["arrival", "departure", "parked"] as const).map((kind) => {
                  const movement = kind === "arrival" ? "arrival" : "departure";
                  const rows = merge(
                    operationalPages[kind] || [],
                    live.rows[kind] || [],
                  ).sort((a, b) =>
                    (kind === "arrival"
                      ? a.arrival
                      : a.departure
                    ).localeCompare(
                      kind === "arrival" ? b.arrival : b.departure,
                    ),
                  );
                  const valid = rows.filter(
                    (b) =>
                      b.bookingStatus === "confirmed" &&
                      b.movementStatus ===
                        (kind === "arrival" ? "waiting" : "parked"),
                  );
                  const filtered =
                    section === "alerts"
                      ? valid.filter(
                          (b) =>
                            lateAfter(b, movement) < now ||
                            (kind === "departure" &&
                              !b.departureEstimated &&
                              Date.parse(b.departureAt) - Date.now() <
                                30 * 60_000),
                        )
                      : valid;
                  return (
                    <section className="panel" key={kind}>
                      <h2>
                        {kind === "arrival"
                          ? "Sosiri"
                          : kind === "departure"
                            ? "Plecări"
                            : "În parcare"}
                      </h2>
                      {!filtered.length && (
                        <p className="empty">Nicio rezervare de afișat.</p>
                      )}
                      <ul className="time-list">
                        {filtered.map((b) => (
                          <li className={`movement-row ${session.role === "admin" ? "with-delete" : ""}`} key={b.id}>
                            <button
                              className="time-row"
                              onClick={() => setSelection(b)}
                            >
                              <span>
                                {stayWhen(b, movement)}
                              </span>
                              <span className="row-client">
                                <strong>{b.name}</strong>
                                <span>
                                  {b.licensePlate} · Transfer:{" "}
                                  {b.customerDetails?.numberOfPersons ??
                                    "Nespecificat"}
                                </span>
                                {hourNote(b, movement) && <small>{hourNote(b, movement)}</small>}
                                {lateAfter(b, movement) < now && (
                                  <small className="late-label">
                                    De verificat · {isEstimated(b, movement) ? "ziua" : "ora"} programată a trecut
                                  </small>
                                )}
                              </span>
                            </button>
                            <button
                              className="button secondary"
                              disabled={busy}
                              onClick={() =>
                                void run(() =>
                                  mutate(
                                    b,
                                    kind === "arrival" ? "arrive" : "depart",
                                  ),
                                )
                              }
                            >
                              {kind === "arrival"
                                ? "Confirmă sosirea"
                                : "Confirmă plecarea"}
                            </button>
                            {session.role === "admin" && <DeleteRecord resource="bookings" id={b.id}
                              label={`${b.code} · ${b.licensePlate}`} disabled={busy}
                              onDeleted={() => afterDeletion("Rezervarea a fost ștearsă definitiv.")} iconOnly />}
                          </li>
                        ))}
                      </ul>
                      {(live.rows[kind].length >= 50 ||
                        operationCursors[kind]) && (
                        <button
                          className="button secondary"
                          disabled={busy || operationCursors[kind] === null}
                          onClick={() => void moreOperations(kind)}
                        >
                          Încarcă mai multe
                        </button>
                      )}
                    </section>
                  );
                })}
              </div>
            </>
          )}
          {section === "bookings" && (
            <section className="panel">
              <div className="filters">
                <label>
                  Caută
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Nume, telefon, auto sau cod"
                  />
                </label>
                <label>
                  Stare
                  <select
                    value={filters.status}
                    onChange={(e) =>
                      changeFilters({ ...filters, status: e.target.value })
                    }
                  >
                    <option value="">Toate</option>
                    <option value="cancellation_pending">
                      Anulare solicitată
                    </option>
                    {Object.entries({ ...bookingLabels, ...movementLabels })
                      .filter(([k]) => k !== "confirmed")
                      .map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Plată
                  <select
                    value={filters.payment}
                    onChange={(e) =>
                      changeFilters({ ...filters, payment: e.target.value })
                    }
                  >
                    <option value="">Toate</option>
                    {Object.entries(paymentLabels).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Sursă
                  <select
                    value={filters.source}
                    onChange={(e) =>
                      changeFilters({ ...filters, source: e.target.value })
                    }
                  >
                    <option value="">Toate</option>
                    <option value="app">Aplicație</option>
                    <option value="manual">Manuală</option>
                    <option value="website">Site</option>
                  </select>
                </label>
                {(["from", "to"] as const).map((key) => (
                  <label key={key}>
                    {key === "from" ? "De la" : "Până la"}
                    <input
                      type="date"
                      value={filters[key]}
                      onChange={(e) =>
                        changeFilters({ ...filters, [key]: e.target.value })
                      }
                    />
                  </label>
                ))}
                <button
                  className="button secondary"
                  onClick={() => void bookings.refresh()}
                >
                  <RefreshCw size={16} />
                  Actualizează
                </button>
              </div>
              <p className="cache-note">
                Căutare după început de cuvânt: minimum 2 caractere sau 4 cifre
                la telefon. Intervalul include sosirea sau plecarea.
              </p>
              <BookingTable
                rows={pages}
                loading={bookings.loading}
                onOpen={setSelection}
                onDelete={session.role === "admin" ? () => afterDeletion("Rezervarea a fost ștearsă definitiv.") : undefined}
              />
              {bookings.data?.nextCursor && (
                <button
                  className="button secondary"
                  onClick={() => setCursor(bookings.data!.nextCursor!)}
                >
                  Încarcă mai multe
                </button>
              )}
            </section>
          )}
          {section === "reports" && (
            <section className="panel">
              <div className="filters">
                <button
                  className="button secondary"
                  onClick={() => changeRange({ ...range, from: day, to: day })}
                >
                  Azi
                </button>
                <button
                  className="button secondary"
                  onClick={() =>
                    changeRange({
                      ...range,
                      from: shiftDay(day, 1),
                      to: shiftDay(day, 1),
                    })
                  }
                >
                  Mâine
                </button>
                {(["from", "to"] as const).map((key) => (
                  <label key={key}>
                    {key === "from" ? "De la" : "Până la"}
                    <input
                      type="date"
                      value={range[key]}
                      onChange={(e) =>
                        changeRange({ ...range, [key]: e.target.value })
                      }
                    />
                  </label>
                ))}
                <label>
                  Tip
                  <select
                    value={range.kind}
                    onChange={(e) =>
                      changeRange({ ...range, kind: e.target.value })
                    }
                  >
                    <option value="">Toate</option>
                    <option value="arrival">Sosiri</option>
                    <option value="departure">Plecări</option>
                  </select>
                </label>
                <button
                  className="button primary"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const blob = await exportCsv(
                          `/admin/reports/export?${reportKey}`,
                        ),
                        url = URL.createObjectURL(blob),
                        a = document.createElement("a");
                      a.href = url;
                      a.download = "raport-parcare.csv";
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                      toast.show(
                        "Export complet generat. Datele pot fi modificate de operatori în timpul generării.",
                      );
                    })
                  }
                >
                  Export CSV complet
                </button>
                <button
                  className="button secondary"
                  onClick={() => void report.refresh()}
                >
                  Actualizează
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Tip</th>
                      <th>Programat</th>
                      <th>Efectiv</th>
                      <th>Client / auto</th>
                      {session.role === "admin" && <th className="booking-action">Acțiuni</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {reportPages.map((m) => (
                      <tr key={m.id}>
                        <td>{m.kind === "arrival" ? "Sosire" : "Plecare"}</td>
                        <td>{m.estimated ? <>{m.scheduledLocal.slice(0, 10)}<small>Oră neconfirmată</small></> : when(m.scheduledLocal)}</td>
                        <td>
                          {m.actualAt ? when(localTime(new Date(m.actualAt))) : "—"}
                        </td>
                        <td>
                          <button
                            className="text-button"
                            onClick={() => void open(m.bookingId)}
                          >
                            {m.name} · {m.licensePlate}
                          </button>
                        </td>
                        {session.role === "admin" && <td className="booking-action"><DeleteRecord resource="bookings"
                          id={m.bookingId} label={`${m.name} · ${m.licensePlate}`} disabled={busy}
                          onDeleted={() => afterDeletion("Rezervarea a fost ștearsă definitiv.")} iconOnly /></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {!reportPages.length && (
                <p className="empty">
                  {report.loading
                    ? "Se încarcă…"
                    : "Nicio mișcare în interval."}
                </p>
              )}
              {report.data?.nextCursor && (
                <button
                  className="button secondary"
                  onClick={() => setReportCursor(report.data!.nextCursor!)}
                >
                  Încarcă mai multe
                </button>
              )}
            </section>
          )}
          {section === "clients" && (
            <section className="panel">
              <h2>Clienți</h2>
              <div className="filters">
                <label>
                  Caută client
                  <input
                    value={clientSearch}
                    onChange={(e) => setClientSearch(e.target.value)}
                    placeholder="Nume, telefon sau email"
                  />
                </label>
                <button
                  className="button secondary"
                  onClick={() => void directory.refresh()}
                >
                  Actualizează
                </button>
              </div>
              {clientPages.map((c) => (
                <div className={`customer-row ${session.role === "admin" ? "with-delete" : ""}`} key={c.id}>
                  <button className="text-button" onClick={() => setClientRecord(c)}>
                    <strong>{c.name || "Client fără nume"}</strong>
                    <small>
                      {c.email || "—"} · {c.phone} · {confirmedCount(c.reservationCount)}
                    </small>
                  </button>
                  <span>
                    {c.ownerUid ? "În aplicație" : "Doar în registru"}
                  </span>
                  <button
                    className="button secondary"
                    onClick={() => void bookFor(c)}
                  >
                    Adaugă rezervare
                  </button>
                  {session.role === "admin" && <DeleteRecord resource="customers" id={c.id} label={c.name}
                    disabled={busy} onDeleted={() => afterDeletion("Clientul a fost șters definitiv.")} iconOnly />}
                </div>
              ))}
              {!clientPages.length && (
                <p className="empty">
                  {searchHint(clientQuery) || (directory.loading ? "Se încarcă…" : "Niciun client.")}
                </p>
              )}
              {directory.data?.nextCursor && (
                <button
                  className="button secondary"
                  onClick={() => setClientCursor(directory.data!.nextCursor!)}
                >
                  Încarcă mai multe
                </button>
              )}
            </section>
          )}
          {section === "loyalty" && (
            <section className="panel">
              <h2>{freeDayProgram ? "Clienți" : "Clienți recurenți"}</h2>
              <div className="filters">
                <label>
                  Caută client
                  <input
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="Început de nume sau telefon"
                  />
                </label>
                <button
                  className="button secondary"
                  onClick={() => void customers.refresh()}
                >
                  Actualizează
                </button>
              </div>
              {loyaltyConfig.data && (
                <p className="cache-note">
                  {freeDayProgram
                    ? "Rezervările confirmate asociate contului din aplicație aduc puncte pentru zile gratuite."
                    : "Minimum două rezervări confirmate, neanulate. Punctele se acordă la încasare."}
                </p>
              )}
              {customerPages.map((c) => (
                <div
                  className="customer-row"
                  key={c.id}
                >
                  <button className="text-button" onClick={() => setCustomer(c)}>
                    <strong>{c.name}</strong>
                    <small>
                      {c.phone} · {confirmedCount(c.reservationCount)}
                    </small>
                  </button>
                  <span>
                    {c.freeDays?.points ?? c.points} puncte
                    <small>
                      {c.freeDays
                        ? `${c.freeDays.available} zile gratuite · ${c.freeDays.reserved} rezervate`
                        : c.benefitStatus === "available"
                          ? `Reducere ${c.benefitPercent}%`
                          : c.benefitStatus === "reserved"
                            ? "Beneficiu rezervat"
                            : "Fără beneficiu disponibil"}
                    </small>
                  </span>
                  {session.role === "admin" && <DeleteRecord resource="customers" id={c.id} label={c.name}
                    disabled={busy} onDeleted={() => afterDeletion("Clientul a fost șters definitiv.")} iconOnly />}
                </div>
              ))}
              {!customerPages.length && (
                <p className="empty">
                  {searchHint(customerQuery) || (customers.loading
                    ? "Se încarcă…"
                    : freeDayProgram ? "Niciun client de afișat." : "Nu există clienți recurenți.")}
                </p>
              )}
              {customers.data?.nextCursor && (
                <button
                  className="button secondary"
                  onClick={() => setCustomerCursor(customers.data!.nextCursor!)}
                >
                  Încarcă mai multe
                </button>
              )}
            </section>
          )}
          {section === "alerts" && (
            <section className="panel">
              <div className="panel-heading">
                <h2>Notificări</h2>
                <button
                  className="button secondary"
                  onClick={() =>
                    void run(async () => {
                      await staffRequest("/admin/notifications/read-all", "POST");
                      invalidateAdmin(["/notifications"]);
                    })
                  }
                >
                  Marchează toate citite
                </button>
              </div>
              {messages.items.map((n) => (
                <div className="customer-row" key={n.id}>
                  <button
                    className="text-button"
                    onClick={() =>
                      void run(async () => {
                        await staffRequest(
                          `/admin/notifications/${n.id}/read`,
                          "POST",
                        );
                        invalidateAdmin(["/notifications"]);
                        // A site order that could not be imported has no booking to open.
                        if (!n.bookingId) return;
                        const result = await staffRequest<{
                          booking: BookingRecord;
                        }>(`/admin/bookings/${n.bookingId}`);
                        setSelection(result.booking);
                      })
                    }
                  >
                    {n.title} · {n.message}
                  </button>
                </div>
              ))}
              {!messages.items.length && (
                <p className="empty">Nicio notificare.</p>
              )}
              {messages.hasMore && (
                <button
                  className="button secondary"
                  onClick={() => void messages.more()}
                >
                  Încarcă mai multe notificări
                </button>
              )}
            </section>
          )}
          {section === "settings" && session.role === "admin" && (
            <Settings
              onSaved={() => {
                toast.show("Setările au fost salvate.");
                setCustomerCursor("");
                setCustomerPages([]);
                clearAdminCache();
              }}
            />
          )}
        </main>
      </div>
      {selection && (
        <BookingEditor
          key={selection === "new" ? `new-${preset?.id || "blank"}` : selection.id}
          booking={selection === "new" ? undefined : selection}
          preset={selection === "new" ? preset : null}
          onDeleted={session.role === "admin" ? () => afterDeletion("Rezervarea a fost ștearsă definitiv.") : undefined}
          onClose={() => {
            setPreset(null);
            setSelection(null);
          }}
          onSaved={(booking, action) => {
            setPreset(null);
            setSelection(booking);
            updateOperationalBooking(booking);
            if (section === "occupancy") refreshOccupancy();
            setPages((old) =>
              old.map((b) => (b.id === booking.id ? booking : b)),
            );
            toast.show(savedMessages[action] || "Rezervarea a fost salvată.");
            invalidateAdmin([
              "/admin/bookings",
              "/admin/customers",
              "/admin/reports",
            ]);
          }}
        />
      )}
      {customer && (
        <CustomerEditor
          key={customer.id}
          customer={customer}
          onDeleted={session.role === "admin" ? () => afterDeletion("Clientul a fost șters definitiv.") : undefined}
          onBookingDeleted={session.role === "admin" ? () => afterDeletion("Rezervarea a fost ștearsă definitiv.") : undefined}
          onClose={() => setCustomer(null)}
          onSaved={(c) => {
            setCustomer(c);
            setCustomerPages((old) =>
              old.map((item) => (item.id === c.id ? c : item)),
            );
            toast.show("Fidelizarea clientului a fost actualizată.");
            invalidateAdmin(["/admin/customers"]);
          }}
          onOpen={(id) => {
            setCustomer(null);
            void open(id);
          }}
          onBook={(record) => void bookFor(record)}
        />
      )}
      {clientRecord && (
        <CustomerEditor
          key={`client-${clientRecord.id}`}
          customer={clientRecord}
          onDeleted={session.role === "admin" ? () => afterDeletion("Clientul a fost șters definitiv.") : undefined}
          onBookingDeleted={session.role === "admin" ? () => afterDeletion("Rezervarea a fost ștearsă definitiv.") : undefined}
          onClose={() => setClientRecord(null)}
          onSaved={(c) => {
            setClientRecord(c);
            setClientPages((old) =>
              old.map((item) => (item.id === c.id ? c : item)),
            );
            toast.show("Fidelizarea clientului a fost actualizată.");
            invalidateAdmin(["/admin/customers"]);
          }}
          onOpen={(id) => {
            setClientRecord(null);
            void open(id);
          }}
          onBook={(record) => void bookFor(record)}
        />
      )}
      {addClient && (
        <CustomerPicker
          mode="new"
          onClose={() => setAddClient(false)}
          onSelect={(record) => {
            setAddClient(false);
            setClientSearch("");
            setClientQuery("");
            setClientCursor("");
            setClientPages([]);
            setClientRecord(record);
            invalidateAdmin(["/admin/customers"]);
          }}
          onRegister={(input) => command("/admin/customers", input)}
        />
      )}
    </div>
  );
}
function merge<T extends { id: string }>(old: T[], next: T[]) {
  const map = new Map(old.map((item) => [item.id, item]));
  next.forEach((item) => map.set(item.id, item));
  return [...map.values()];
}
function BookingTable({
  rows,
  loading,
  onOpen,
  onDelete,
}: {
  rows: BookingRecord[];
  loading: boolean;
  onOpen: (b: BookingRecord) => void;
  onDelete?: () => void;
}) {
  return (
    <>
      <div className="table-wrap">
        <table className="booking-table">
          <thead>
            <tr>
              <th>Cod / Client</th>
              <th>Auto / Telefon</th>
              <th>Sosire / Plecare</th>
              <th>Stare</th>
              <th>Plată</th>
              <th>Total</th>
              {onDelete && <th className="booking-action">Acțiuni</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td>
                  <button className="text-button" onClick={() => onOpen(b)}>
                    <strong>{b.name}</strong>
                    <small>{b.code}</small>
                  </button>
                </td>
                <td data-label="Auto / Telefon">
                  {b.licensePlate}
                  <small>{b.phone}</small>
                  <small>
                    Transfer:{" "}
                    {b.customerDetails?.numberOfPersons ?? "Nespecificat"}
                  </small>
                </td>
                <td data-label="Sosire / Plecare">
                  {stayWhen(b, "arrival")}
                  <small>{stayWhen(b, "departure")}</small>
                  {(isEstimated(b, "arrival") || isEstimated(b, "departure")) && <small>Oră neconfirmată</small>}
                </td>
                <td data-label="Stare">
                  <span className="pill" data-state={label(b)}>
                    {label(b)}
                  </span>
                </td>
                <td data-label="Plată">{paymentLabels[b.paymentStatus]}</td>
                <td data-label="Total">{currency.format(b.pricing.totalBani / 100)}</td>
                {onDelete && <td className="booking-action"><DeleteRecord resource="bookings" id={b.id}
                  label={`${b.code} · ${b.licensePlate}`} disabled={false} onDeleted={onDelete} iconOnly /></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && (
        <p className="empty">{loading ? "Se încarcă…" : "Nicio rezervare."}</p>
      )}
    </>
  );
}
function BookingEditor({
  booking,
  preset,
  onClose,
  onSaved,
  onDeleted,
}: {
  booking?: BookingRecord;
  preset?: LoyaltyRecord | null;
  onClose: () => void;
  onSaved: (b: BookingRecord, action: string) => void;
  onDeleted?: () => void;
}) {
  const confirmAction = useConfirmation();
  const [invalidField, setInvalidField] = useState("");
  const errorRef = useRef<HTMLDivElement>(null);
  const dialog = useModal(),
    command = useCommand();
  const [current, setCurrent] = useState(booking),
    [editing, setEditing] = useState(!booking),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [overCapacity, setOverCapacity] = useState(false),
    [reason, setReason] = useState(""),
    [auditCursor, setAuditCursor] = useState(""),
    [auditRows, setAuditRows] = useState<AuditRecord[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState(preset || null);
  const [picker, setPicker] = useState<"search" | "new" | null>(null);
  const [loadingCustomer, setLoadingCustomer] = useState(!!preset);
  const [manualTotal, setManualTotal] = useState("");
  const [clientVehicles, setClientVehicles] = useState<SavedCar[]>([]);
  const [clientProfile, setClientProfile] = useState<CustomerProfile | null>(null);
  const [editClient, setEditClient] = useState<CustomerProfile | null>(null);
  const [values, setValues] = useState<BookingInput>(() =>
    booking
      ? {
          ...(booking.customerDetails
            ? { customerDetails: booking.customerDetails }
            : {}),
          name: booking.name,
          phone: booking.phone,
          licensePlate: booking.licensePlate,
          flight: booking.flight,
          arrival: booking.arrival,
          departure: booking.departure,
        }
      : {
          customerDetails: emptyDetails(),
          name: "",
          phone: "",
          licensePlate: "",
          flight: "",
          arrival: localTime(),
          departure: "",
        },
  );
  const pristine = useRef(JSON.stringify(values));
  const dirty = editing && (JSON.stringify(values) !== pristine.current || manualTotal !== "" || reason !== "");
  async function requestClose() {
    if (busy) return;
    if (dirty && !(await confirmAction("Renunți la modificări?", "Modificările nesalvate din formular se pierd."))) return;
    onClose();
  }
  useEffect(() => {
    if (!error) return;
    const field = invalidField && document.getElementById(`booking-field-${invalidField}`);
    if (field) field.focus();
    else {
      errorRef.current?.scrollIntoView({ block: "nearest" });
      errorRef.current?.focus();
    }
  }, [error, invalidField]);
  function pickCar(car: SavedCar) {
    setValues((old) => ({
      ...old, licensePlate: car.plate, savedCarId: car.id,
      ...(old.customerDetails ? {
        customerDetails: { ...old.customerDetails, carModel: car.model, carType: car.type },
      } : {}),
    }));
  }

  useEffect(() => {
    if (current || !selectedCustomer) return;
    let active = true;
    void staffRequest<{ profile: CustomerProfile }>(`/admin/customers/${selectedCustomer.id}`)
      .then(({ profile }) => {
        if (!active) return;
        const car = profile.cars.find((item) => item.id === profile.preferredCarId);
        setClientProfile(profile);
        setClientVehicles(profile.cars);
        setValues((old) => ({
          ...old,
          name: `${profile.firstName} ${profile.lastName}`.trim(),
          phone: profile.phone,
          licensePlate: car?.plate || "",
          savedCarId: car?.id,
          customerDetails: {
            ...emptyDetails("", profile.email, profile.savedBilling),
            firstName: profile.firstName,
            lastName: profile.lastName,
            carModel: car?.model || "",
            carType: car?.type || "",
            numberOfPersons: old.customerDetails?.numberOfPersons || 1,
            orderNotes: old.customerDetails?.orderNotes || "",
          },
        }));
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : "Fișa clientului nu s-a încărcat.");
      })
      .finally(() => { if (active) setLoadingCustomer(false); });
    return () => { active = false; };
  }, [current, selectedCustomer]);

  function chooseClient(client: LoyaltyRecord) {
    setPicker(null);
    setError("");
    setClientProfile(null);
    setClientVehicles([]);
    setLoadingCustomer(true);
    setSelectedCustomer({ ...client });
  }

  async function openClientEditor() {
    if (!selectedCustomer || busy) return;
    setBusy(true);
    setError("");
    try {
      setEditClient(await loadCustomerProfileForEdit(selectedCustomer.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Fișa clientului nu s-a încărcat.");
    } finally {
      setBusy(false);
    }
  }
  const audit = useAdminResource<Page<AuditRecord>>(
    current
      ? `/admin/bookings/${current.id}/audit?cursor=${encodeURIComponent(auditCursor)}`
      : null,
  );
  useEffect(() => {
    if (booking) setCurrent(booking);
  }, [booking]);
  useEffect(() => {
    if (audit.data)
      setAuditRows((old) =>
        auditCursor ? merge(old, audit.data!.items) : audit.data!.items,
      );
  }, [audit.data, auditCursor]);
  async function save(action = "edit", allowOverCapacity = false) {
    if (busy || (!current && (!selectedCustomer || loadingCustomer || !clientProfile?.complete || !values.savedCarId))) return;
    setBusy(true);
    setError("");
    setInvalidField("");
    setOverCapacity(false);
    try {
      if ((action === "edit" || !current) && values.arrival && values.departure && values.departure <= values.arrival) {
        setInvalidField("departure");
        throw new Error("Plecarea trebuie să fie după sosire.");
      }
      if ((action === "edit" || !current) && !validPlate(values.licensePlate)) throw new Error(plateError);
      const formatted = { ...values, licensePlate: formatPlate(values.licensePlate) };
      if (!current || action === "edit") {
        if (!values.customerDetails) throw new Error("Completează datele clientului.");
        const message = Object.values(detailErrors(values.customerDetails, staffOptionalFields))[0];
        if (message) throw new Error(message);
      }
      if (!allowOverCapacity) {
        const titles: Record<string, string> = {
          edit: current ? "Salvează modificările rezervării?" : "Creează rezervarea?",
          confirm: "Confirmă cererea de rezervare?",
          arrive: "Confirmă sosirea?",
          depart: "Confirmă plecarea?",
          "payment-at-site": "Înregistrează plata?",
          cancel: "Confirmă anularea rezervării?",
          "reject-cancellation": "Respinge cererea de anulare?",
        };
        const amount = action === "payment-at-site" && current
          ? ` · ${currency.format(current.pricing.totalBani / 100)}` : "";
        const accepted = await confirmAction(titles[action] || "Confirmă operațiunea?",
          `${current?.code || "Rezervare nouă"} · ${formatted.licensePlate} · ${formatted.name}${amount}`);
        if (!accepted) return;
      }
      const result = await command<{ booking: BookingRecord }>(
        current
          ? action === "edit"
            ? `/admin/bookings/${current.id}`
            : `/admin/bookings/${current.id}/${action}`
          : "/admin/bookings",
        current
          ? {
              expectedRevision: current.revision,
              reason,
              ...(action === "edit"
                ? {
                    details: formatted,
                    ...(allowOverCapacity ? { allowOverCapacity: true } : {}),
                    ...(manualTotal !== ""
                      ? {
                          manualTotalBani: Math.round(
                            Number(manualTotal) * 100,
                          ),
                        }
                      : {}),
                  }
                : {}),
            }
          : {
              ...formatted,
              customerId: selectedCustomer!.id,
              ...(manualTotal !== ""
                ? {
                    manualTotalBani: Math.round(Number(manualTotal) * 100),
                    reason,
                  }
                : {}),
            },
        current && action === "edit" ? "PATCH" : "POST",
      );
      setCurrent(result.booking);
      setEditing(false);
      setOverCapacity(false);
      pristine.current = JSON.stringify(values);
      setManualTotal("");
      setReason("");
      onSaved(result.booking, current ? action : "create");
      setAuditCursor("");
      invalidateAdmin(["/audit"]);
    } catch (e) {
      const capacity =
        e instanceof ApiFailure &&
        e.status === 409 &&
        e.message.includes("Nu sunt locuri disponibile");
      setOverCapacity(capacity);
      if (e instanceof ApiFailure && e.message.startsWith("Plecarea")) setInvalidField("departure");
      setError(
        e instanceof Error
          ? e.message
          : "Salvarea nu a reușit. Datele sunt păstrate.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
    <dialog
      ref={dialog}
      className={`booking-dialog ${!current && selectedCustomer ? "booking-create-detail" : ""} ${current && !editing ? "booking-view" : ""} ${!current && !selectedCustomer ? "booking-choice" : ""}`}
      aria-labelledby="booking-title"
      onCancel={(event) => {
        event.preventDefault();
        void requestClose();
      }}
    >
      <div className="dialog-head">
        {current && !editing ? (
          <div className="booking-view-heading">
            <span className="booking-view-icon"><CalendarDays size={24} /></span>
            <div><h2 id="booking-title">Detalii rezervare</h2><p>{current.code}</p></div>
            <span className="pill" data-state={label(current)}>{label(current)}</span>
            <strong className="booking-view-name">{current.name}</strong>
          </div>
        ) : !current && selectedCustomer ? (
          <div className="booking-choice-heading">
            <span className="booking-choice-icon"><CalendarDays size={24} /></span>
            <div><h2 id="booking-title">Rezervare nouă</h2><p>Completează rapid detaliile rezervării.</p></div>
          </div>
        ) : !current && !selectedCustomer ? (
          <div className="booking-choice-heading">
            <span className="booking-choice-icon"><CalendarDays size={26} /></span>
            <div>
              <h2 id="booking-title">Rezervare nouă</h2>
              <p>Alege cum vrei să creezi rezervarea.</p>
            </div>
          </div>
        ) : (
          <div>
            <h2 id="booking-title">{current ? current.name : "Rezervare nouă"}</h2>
            {current && <p>{current.code} · {label(current)}</p>}
          </div>
        )}
        <button
          className="icon-button"
          aria-label="Închide"
          disabled={busy}
          onClick={() => void requestClose()}
        >
          <X />
        </button>
      </div>
      <div className="dialog-body detail-sections">
        {error && (
          <div role="alert" ref={errorRef} tabIndex={-1}>
            <p className="error">{error}</p>
            {current && (
              <button
                className="button secondary"
                onClick={() =>
                  void staffRequest<{ booking: BookingRecord }>(
                    `/admin/bookings/${current.id}`,
                  )
                    .then((result) => {
                      setCurrent(result.booking);
                      setError(
                        "Versiunea actuală a fost încărcată. Formularul tău este păstrat; verifică diferențele înainte de salvare.",
                      );
                    })
                    .catch((e) => setError(e.message))
                }
              >
                Reîncarcă versiunea actuală
              </button>
            )}
            {overCapacity && (
              <button
                className="button primary"
                disabled={busy || reason.trim().length < 3}
                onClick={() => void save("edit", true)}
              >
                Confirmă peste limita de locuri
              </button>
            )}
          </div>
        )}
        {!current && !selectedCustomer && (
          <div className="booking-choice-options">
            <button type="button" className="booking-choice-card existing" onClick={() => setPicker("search")}>
              <span className="booking-choice-icon"><UserRoundSearch size={27} /></span>
              <span><strong>Selectează client existent</strong><small>Caută și continuă cu un client deja salvat.</small></span>
            </button>
            <button type="button" className="booking-choice-card" onClick={() => setPicker("new")}>
              <span className="booking-choice-icon"><UserRoundPlus size={27} /></span>
              <span><strong>Adaugă client nou</strong><small>Creează rapid un client și rezervarea.</small></span>
            </button>
          </div>
        )}
        {!current && selectedCustomer && (
          <div className="client-chip">
            <span>
              <strong>{clientProfile ? `${clientProfile.firstName} ${clientProfile.lastName}`.trim() : selectedCustomer.name}</strong>
              {" · "}{clientProfile?.phone || selectedCustomer.phone}
              {(clientProfile?.email || selectedCustomer.email) && ` · ${clientProfile?.email || selectedCustomer.email}`}
            </span>
            <button type="button" className="button secondary" disabled={busy} onClick={() => setPicker("search")}>
              Schimbă clientul
            </button>
            {clientProfile && (
              <button type="button" className="button secondary" disabled={busy} onClick={() => void openClientEditor()}>
                {clientProfile.complete ? "Editează fișa clientului" : "Completează fișa clientului"}
              </button>
            )}
          </div>
        )}
        {loadingCustomer && <p role="status">Se încarcă datele clientului…</p>}
        {!current && clientProfile && !clientProfile.complete && (
          <p role="status">Completează datele de contact, facturarea și cel puțin o mașină pentru a continua.</p>
        )}
        {!current && clientProfile?.complete && !loadingCustomer && (
          <div className="booking-create-summary">
            <SummaryCard icon={<CarFront />} title="Mașină selectată" value={values.licensePlate || "—"} detail={[values.customerDetails?.carModel, values.customerDetails?.carType].filter(Boolean).join(" · ")} />
            <SummaryCard icon={<CalendarDays />} title="Sosire programată" value={bookingDate(values.arrival)} />
            <SummaryCard icon={<CalendarDays />} title="Plecare programată" value={bookingDate(values.departure)} />
          </div>
        )}
        {editing ? (current || (clientProfile?.complete && !loadingCustomer)) && (
          <form
            className="booking-entry"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="booking-entry-main">
              {!current && <h3 className="booking-create-heading"><CalendarDays size={17} /> Detalii rezervare</h3>}
              {!current && (
                <div className="car-picker">
                  <span>Mașină</span>
                  <div className="car-picker-options">
                    {clientVehicles.map((car) => (
                      <button
                        key={car.id}
                        type="button"
                        className="button secondary"
                        aria-pressed={values.savedCarId === car.id}
                        onClick={() => pickCar(car)}
                      >
                        {car.plate} · {car.model} · {car.type}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="form-grid">
                {(
                  [
                    ["name", "Nume client", "text"],
                    ["phone", "Telefon", "tel"],
                    ["licensePlate", "Număr auto", "text"],
                    ["flight", "Zbor (opțional)", "text"],
                    ["arrival", "Sosire programată", "datetime-local"],
                    ["departure", "Plecare programată", "datetime-local"],
                  ] as const
                )
                  .filter(
                    ([key]) =>
                      !!current || !["licensePlate", "name", "phone"].includes(key),
                  )
                  .map(([key, label, type]) => (
                  <label key={key} style={{ alignSelf: "start" }}>
                    {label}
                    <input
                      id={`booking-field-${key}`}
                      aria-invalid={invalidField === key || undefined}
                      aria-describedby={invalidField === key ? "booking-field-error" : undefined}
                      type={type}
                      required={key !== "flight"}
                      value={values[key]}
                      onBlur={key === "licensePlate" ? () => setValues(old => ({ ...old, licensePlate: formatPlate(old.licensePlate) })) : undefined}
                      disabled={
                        busy || (key === "name" && !!values.customerDetails)
                      }
                      onChange={(e) =>
                        setValues({ ...values, [key]: key === "licensePlate" ? plateInput(e.target.value) : e.target.value })
                      }
                    />
                    {current && (key === "arrival" || key === "departure") && isEstimated(current, key) &&
                      values[key].slice(11) === current[key].slice(11) &&
                      <small>Oră neconfirmată, pusă doar pentru ocupare. Scrie ora stabilită cu clientul.</small>}
                    {invalidField === key && error ? <span id="booking-field-error" className="field-error">{error}</span> : null}
                  </label>
                ))}
              </div>
              <p className="cache-note">
                Orele sunt ale parcării (Europe/Bucharest). Totalul este calculat
                pe server din tarifele configurate.
                {current?.source === "website" && " Pentru rezervarea de pe site, totalul se păstrează cât timp zilele rămân aceleași."}
              </p>
              {(!current || current.paymentStatus === "unpaid") && (
                <label>
                  Total personalizat (lei, opțional)
                  <input
                    type="number"
                    min="0"
                    max="1000000"
                    step="0.01"
                    value={manualTotal}
                    onChange={(e) => setManualTotal(e.target.value)}
                    placeholder="Gol = tariful calculat"
                  />
                </label>
              )}
              {(current || manualTotal !== "") && (
                <label>
                  Motivul modificării
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    maxLength={500}
                  />
                </label>
              )}
            </div>
            {!current && values.customerDetails ? (
              <fieldset>
                <legend><UserRound size={17} /> Client și transfer</legend>
                <CustomerDetailsReadOnly value={values.customerDetails} />
                <div className="form-grid">
                  <label>Persoane transfer
                    <input type="number" min={1} required value={values.customerDetails.numberOfPersons || ""} onChange={(e) => {
                      const numberOfPersons = Number(e.target.value);
                      setValues((old) => ({ ...old, customerDetails: { ...old.customerDetails!, numberOfPersons } }));
                    }} />
                  </label>
                  <label>Observații (opțional)
                    <input maxLength={1000} value={values.customerDetails.orderNotes} onChange={(e) => {
                      const orderNotes = e.target.value;
                      setValues((old) => ({ ...old, customerDetails: { ...old.customerDetails!, orderNotes } }));
                    }} />
                  </label>
                </div>
              </fieldset>
            ) : values.customerDetails ? (
              <CustomerDetailsForm
                value={values.customerDetails}
                onChange={(customerDetails) => {
                  setValues({
                    ...values,
                    customerDetails,
                    name: `${customerDetails.firstName} ${customerDetails.lastName}`.trim(),
                  });
                }}
              />
            ) : (
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  setValues({
                    ...values,
                    customerDetails: emptyDetails(values.name),
                  })
                }
              >
                Completează datele suplimentare
              </button>
            )}
            <div className="actions">
              <button className="button primary" disabled={busy}>
                {busy ? "Se salvează…" : "Salvează"}
              </button>
              <button type="button" className="button secondary" disabled={busy}
                onClick={() => void (async () => {
                  if (dirty && !(await confirmAction("Renunți la modificări?", "Modificările nesalvate din formular se pierd."))) return;
                  if (!current) return onClose();
                  setValues(JSON.parse(pristine.current));
                  setManualTotal("");
                  setReason("");
                  setInvalidField("");
                  setError("");
                  setEditing(false);
                })()}>
                {current ? "Înapoi la detalii" : "Renunță"}
              </button>
            </div>
          </form>
        ) : (
          current && (
            <>
              <div className="booking-summary">
                <SummaryCard icon={<CalendarDays />} title="Sosire programată" value={bookingDate(shownTime(current, "arrival"))} detail={hourNote(current, "arrival")} />
                <SummaryCard icon={<CalendarDays />} title="Plecare programată" value={bookingDate(shownTime(current, "departure"))} detail={hourNote(current, "departure")} />
                <SummaryCard icon={<CarFront />} title="Autovehicul" value={current.licensePlate || "—"} detail={[current.customerDetails?.carModel, current.customerDetails?.carType].filter(Boolean).join(" · ")} />
                <SummaryCard icon={<CreditCard />} title="Plată" value={currency.format(current.pricing.totalBani / 100)} detail={current.paymentMethod === "online" ? "Plată online" : current.paymentMethod === "at_parking" ? "Plată la parcare" : "Metodă nespecificată"} payment={current.loyaltyV2 && current.pricing.totalBani === 0 && ["reserved", "consumed"].includes(current.loyaltyV2.freeDay) ? "Acoperită prin fidelitate" : paymentLabels[current.paymentStatus]} />
              </div>
              <div className="booking-detail-grid">
                <BookingPanel title="Date client" icon={<UserRound />} rows={[
                  ["Nume", current.name], ["Telefon", current.phone], ["Email", current.customerDetails?.email],
                  ["Adresă", current.customerDetails?.address], ["Județ", current.customerDetails?.county], ["Țară", current.customerDetails?.country],
                ]} />
                <BookingPanel title="Detalii rezervare" icon={<CalendarDays />} rows={[
                  ["Persoane transfer", current.customerDetails?.numberOfPersons], ["Localitate / sector", current.customerDetails?.city],
                  ["Sosire programată", bookingDate(shownTime(current, "arrival"))], ["Plecare programată", bookingDate(shownTime(current, "departure"))],
                  ...(current.flightHours ? [["Decolare (scrisă de client)", current.flightHours.takeoff], ["Aterizare (scrisă de client)", current.flightHours.landing]] : []),
                  ["Zbor", current.flight], ["Observații", current.customerDetails?.orderNotes],
                  ...(current.websiteOrder ? [["Comandă site", `#${current.websiteOrder}`]] : []),
                  ...(current.arrivedAt ? [["Sosire efectivă", bookingDate(localTime(new Date(current.arrivedAt)))]] : []),
                  ...(current.departedAt ? [["Plecare efectivă", bookingDate(localTime(new Date(current.departedAt)))]] : []),
                ]} />
                <BookingPanel title="Facturare" icon={<Building2 />} rows={[
                  ["Facturare", current.customerDetails ? (current.customerDetails.billingType === "company" ? "Firmă" : "Persoană fizică") : undefined],
                  ...(current.customerDetails?.billingType === "company" ? [
                    ["Denumire firmă", current.customerDetails.company], ["CUI / CIF", current.customerDetails.companyVAT],
                    ["Registrul Comerțului", current.customerDetails.companyReg], ["Adresă firmă", current.customerDetails.companyAddress],
                  ] : []),
                  ...(current.customerDetails?.postalCode ? [["Cod poștal", current.customerDetails.postalCode]] : []),
                ]} />
                <section className="booking-info-panel booking-activity">
                  <h3><Activity size={20} /> Activitate</h3>
                  <div className="booking-activity-scroll" tabIndex={0} role="region" aria-label="Istoric activitate">
                  <ol className="booking-timeline">
                    {auditRows.map((a) => (
                      <li key={a.id}><strong>{activityLabels[a.action] || "Activitate înregistrată"}</strong>
                        <small>{new Date(a.createdAt).toLocaleString("ro-RO", { timeZone: "Europe/Bucharest" })}</small>
                        {a.reason && <small>{a.reason}</small>}
                      </li>
                    ))}
                  </ol>
                  {audit.data?.nextCursor && <button className="button secondary" onClick={() => setAuditCursor(audit.data!.nextCursor!)}>Mai multă activitate</button>}
                  </div>
                </section>
              </div>
              {current.cancellationRequest && (
                <div className="notice cancellation-request">
                  <span>
                    Cerere de anulare{" "}
                    {cancellationLabels[current.cancellationRequest.status]} ·{" "}
                    {current.cancellationRequest.reason}
                  </span>
                  {current.cancellationRequest.status === "pending" && (
                    <div className="actions">
                      {!reason.trim() && (
                        <span className="cancellation-hint">
                          Completează motivul de mai jos.
                        </span>
                      )}
                      <button
                        className="button danger"
                        disabled={busy || !reason.trim()}
                        onClick={() => void save("cancel")}
                      >
                        Aprobă anularea
                      </button>
                      <button
                        className="button secondary"
                        disabled={busy || !reason.trim()}
                        onClick={() => void save("reject-cancellation")}
                      >
                        Respinge anularea
                      </button>
                    </div>
                  )}
                </div>
              )}
              {current.pricing.discountBani > 0 && (
                <p>
                  Reducere:{" "}
                  {currency.format(current.pricing.discountBani / 100)}
                </p>
              )}
              {current.priceDifferenceBani !== 0 && (
                <p className="notice">
                  Diferență de regularizat:{" "}
                  {currency.format(current.priceDifferenceBani / 100)}.
                  Încasarea rămâne{" "}
                  {currency.format(current.paidAmountBani / 100)}.
                </p>
              )}
              {onDeleted && (
                <DeleteRecord resource="bookings" id={current.id} label={`${current.code} · ${current.licensePlate}`}
                  disabled={busy} onDeleted={onDeleted} />
              )}
              {current.bookingStatus !== "cancelled" && (
                <>
                  <label>
                    Motiv (obligatoriu pentru anulare)
                    <input
                      value={reason}
                      maxLength={500}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </label>
                  <div className="actions booking-view-actions">
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() => setEditing(true)}
                    >
                      <Pencil size={17} /> Editează
                    </button>
                    {current.bookingStatus === "requested" && (
                      <button
                        className="button primary"
                        disabled={busy}
                        onClick={() => void save("confirm")}
                      >
                        Confirmă cererea
                      </button>
                    )}
                    {current.bookingStatus === "confirmed" &&
                      current.movementStatus === "waiting" && (
                        <button
                          className="button primary"
                          disabled={busy}
                          onClick={() => void save("arrive")}
                        >
                          <Check size={18} /> Confirmă sosirea
                        </button>
                      )}
                    {current.movementStatus === "parked" && (
                      <button
                        className="button primary"
                        disabled={busy}
                        onClick={() => void save("depart")}
                      >
                        Confirmă plecarea
                      </button>
                    )}
                    {current.bookingStatus === "confirmed" &&
                      current.paymentStatus === "unpaid" &&
                      !(
                        current.loyaltyV2 && current.pricing.totalBani === 0
                      ) && (
                        <button
                          className="button secondary"
                          disabled={busy}
                          onClick={() => void save("payment-at-site")}
                        >
                          <CreditCard size={17} /> Înregistrează plata
                        </button>
                      )}
                    {current.movementStatus !== "parked" && (
                      <button
                        className="button danger"
                        disabled={busy || !reason.trim()}
                        onClick={() => void save("cancel")}
                      >
                        <Trash2 size={17} /> Anulează rezervarea
                      </button>
                    )}
                  </div>
                  <p className="cache-note">
                    Încasarea se înregistrează după primirea banilor. Anularea
                    păstrează istoricul plății și nu produce rambursare.
                  </p>
                </>
              )}
            </>
          )
        )}
      </div>
    </dialog>
    {editClient && selectedCustomer && (
      <EditCustomerProfile
        profile={editClient}
        onClose={() => setEditClient(null)}
        onSave={(details) => command(`/admin/customers/${selectedCustomer.id}`, {
          details, customerRevision: editClient.customerRevision, profileRevision: editClient.profileRevision,
        }, "PATCH")}
        onSaved={({ customer }) => {
          invalidateAdmin(["/admin/customers"]);
          setEditClient(null);
          chooseClient(customer);
        }}
      />
    )}
    {picker && (
      <CustomerPicker
        mode={picker}
        onClose={() => setPicker(null)}
        onSelect={chooseClient}
        onRegister={(input) => command("/admin/customers", input)}
      />
    )}
    </>
  );
}
function bookingDate(value: string) {
  if (!value) return "—";
  const [date, time] = value.split("T");
  const parts = date.split("-").map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return value;
  const formatted = new Intl.DateTimeFormat("ro-RO", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    .format(new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])));
  return time ? `${formatted}, ${time.slice(0, 5)}` : formatted;
}

function SummaryCard({ icon, title, value, detail, payment }: {
  icon: React.ReactNode; title: string; value: string; detail?: string; payment?: string;
}) {
  return <div className="booking-summary-card"><span className="booking-view-icon">{icon}</span><div>
    <small>{title}</small><strong>{value}</strong>
    {payment && <span className={`booking-payment ${payment === "Neachitat" ? "unpaid" : ""}`}>{payment}</span>}
    {detail && <small>{detail}</small>}
  </div></div>;
}

function BookingPanel({ title, icon, rows }: {
  title: string; icon: React.ReactNode; rows: (string | number | undefined | null)[][];
}) {
  return <section className="booking-info-panel"><h3>{icon} {title}</h3><dl>
    {rows.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value || "—"}</dd></div>)}
  </dl></section>;
}
function wholeNumber(value: number | undefined, min: number, max: number) {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}
function phoneProblem(value: string | undefined) {
  const text = (value ?? "").trim();
  if (!text) return "";
  if (
    text.length < 9 ||
    text.length > 32 ||
    !/^\+?[\d ()-]+$/.test(text) ||
    !/^\d{9,15}$/.test(text.replace(/\D/g, ""))
  )
    return "Telefonul trebuie să aibă între 9 și 15 cifre.";
  return "";
}
function urlProblem(value: string | undefined) {
  const text = (value ?? "").trim();
  if (!text) return "";
  try {
    if (text.length > 2048 || new URL(text).protocol !== "https:")
      return "Adresa trebuie să înceapă cu https://.";
  } catch {
    return "Adresa trebuie să înceapă cu https://.";
  }
  return "";
}
function settingsProblems(
  values: BookingConfig,
  capacityRequired: boolean,
): Record<string, string> {
  const problems: Record<string, string> = {};
  const set = (key: string, message: string) => {
    if (message) problems[key] = message;
  };
  set("operatorPhone", phoneProblem(values.operatorPhone));
  set("privacyPolicyUrl", urlProblem(values.privacyPolicyUrl));
  if (values.capacity === undefined) {
    if (capacityRequired) problems.capacity = "Completează numărul de locuri.";
  } else if (!wholeNumber(values.capacity, 1, 100000))
    problems.capacity = "Numărul de locuri trebuie să fie între 1 și 100000.";
  if (values.loyaltyVersion === 2) {
    if (!wholeNumber(values.reservationsPerFreeDay, 1, 100))
      problems.reservationsPerFreeDay =
        values.reservationsPerFreeDay === undefined
          ? "Completează numărul de rezervări."
          : "Numărul de rezervări trebuie să fie între 1 și 100.";
  } else {
    if (!wholeNumber(values.pointsPerDay, 0, 10000))
      problems.pointsPerDay = "Punctele pe zi trebuie să fie între 0 și 10000.";
    if (!wholeNumber(values.benefitThreshold, 1, 1_000_000))
      problems.benefitThreshold = "Pragul de puncte trebuie să fie cel puțin 1.";
    if (!wholeNumber(values.benefitPercent, 1, 100))
      problems.benefitPercent = "Reducerea trebuie să fie între 1 și 100.";
  }
  if (!wholeNumber(values.arrivalReminderMinutes, 0, 10080))
    problems.arrivalReminderMinutes =
      values.arrivalReminderMinutes === undefined
        ? "Completează mementoul de sosire."
        : "Mementoul de sosire trebuie să fie între 0 și 10080 de minute.";
  if (!wholeNumber(values.departureReminderMinutes, 0, 1440))
    problems.departureReminderMinutes =
      values.departureReminderMinutes === undefined
        ? "Completează mementoul de plecare."
        : "Mementoul de plecare trebuie să fie între 0 și 1440 de minute.";
  return problems;
}
function settingsBody(values: BookingConfig) {
  const v2 = values.loyaltyVersion === 2;
  const body: Record<string, unknown> = {
    expectedRevision: values.revision,
    dailyRateBani: values.dailyRateBani,
    requestsEnabled: values.requestsEnabled,
    loyaltyEnabled: values.loyaltyEnabled,
    pointsPerDay: v2
      ? wholeNumber(values.pointsPerDay, 0, 10000)
        ? values.pointsPerDay
        : 0
      : values.pointsPerDay,
    benefitThreshold: v2
      ? wholeNumber(values.benefitThreshold, 1, 1_000_000)
        ? values.benefitThreshold
        : 100
      : values.benefitThreshold,
    benefitPercent: v2
      ? wholeNumber(values.benefitPercent, 1, 100)
        ? values.benefitPercent
        : 10
      : values.benefitPercent,
    arrivalReminderMinutes: values.arrivalReminderMinutes,
    departureReminderMinutes: values.departureReminderMinutes,
    onlineDiscountPercent: values.onlineDiscountPercent,
    atParkingDiscountPercent: values.atParkingDiscountPercent,
    operatorPhone: (values.operatorPhone ?? "").trim(),
    privacyPolicyUrl: (values.privacyPolicyUrl ?? "").trim(),
  };
  if (values.capacity !== undefined) body.capacity = values.capacity;
  if (values.loyaltyVersion) body.loyaltyVersion = values.loyaltyVersion;
  if (wholeNumber(values.reservationsPerFreeDay, 1, 100))
    body.reservationsPerFreeDay = values.reservationsPerFreeDay;
  if (values.priceTableBani?.length) body.priceTableBani = values.priceTableBani;
  return body;
}
/** Settings the "Fidelizare și parcare" tab owns; the tariff tab never sends them changed. */
const generalSettingKeys = [
  "operatorPhone",
  "privacyPolicyUrl",
  "capacity",
  "requestsEnabled",
  "loyaltyEnabled",
  "loyaltyVersion",
  "reservationsPerFreeDay",
  "pointsPerDay",
  "benefitThreshold",
  "benefitPercent",
  "arrivalReminderMinutes",
  "departureReminderMinutes",
] as const;
type SettingsTab = "tariffs" | "general" | "mobile";
const settingsTabs: [SettingsTab, string][] = [
  ["tariffs", "Tarife"],
  ["general", "Fidelizare și parcare"],
  ["mobile", "Actualizare aplicație"],
];
function Settings({ onSaved }: { onSaved: () => void }) {
  const [tab, setTab] = useState<SettingsTab>("tariffs");
  const resource = useAdminResource<{ config: BookingConfig }>("/config", 900_000),
    command = useCommand();
  const [saved, setSaved] = useState<BookingConfig | null>(null);
  const fetched = resource.data?.config;
  // The newest of what the server answered to a save and what it last returned on a read.
  const config =
    saved && (!fetched || saved.revision >= fetched.revision) ? saved : fetched ?? null;
  // Each tab sends its own fields over the latest settings, so the other tab's unsaved
  // edits are neither sent nor lost.
  async function save(patch: Partial<BookingConfig>) {
    if (!config) throw new Error("Setările nu sunt încărcate.");
    const result = await command<{ config: BookingConfig }>(
      "/admin/config",
      settingsBody({ ...config, ...patch }),
      "PUT",
    );
    setSaved(result.config);
    onSaved();
    return result.config;
  }
  return (
    <>
      <div className="segmented settings-tabs" role="group" aria-label="Categorii de setări">
        {settingsTabs.map(([key, label]) => (
          <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "mobile" ? (
        <MobileUpdateSettings />
      ) : !config ? (
        <p>{resource.error || "Se încarcă setările…"}</p>
      ) : (
        <>
          <div hidden={tab !== "tariffs"}>
            <TariffSettings config={config} save={save} reload={resource.refresh} />
          </div>
          <div hidden={tab !== "general"}>
            <BookingSettings
              config={config}
              capacityRequired={fetched?.capacity != null}
              save={save}
              reload={resource.refresh}
            />
          </div>
        </>
      )}
    </>
  );
}
function BookingSettings({
  config,
  capacityRequired,
  save,
  reload,
}: {
  config: BookingConfig;
  capacityRequired: boolean;
  save: (patch: Partial<BookingConfig>) => Promise<BookingConfig>;
  reload: () => Promise<void>;
}) {
  const confirmAction = useConfirmation();
  const [values, setValues] = useState<BookingConfig>(config),
    [error, setError] = useState(""),
    [fieldErrors, setFieldErrors] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false);
  function edit(patch: Partial<BookingConfig>) {
    setValues((current) => ({ ...current, ...patch }));
    setFieldErrors((current) => {
      const next = { ...current };
      for (const key of Object.keys(patch)) delete next[key];
      return next;
    });
  }
  return (
    <section className="panel">
      <h2>Fidelizare și parcare</h2>
      <form
        className="settings-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          const problems = settingsProblems(values, capacityRequired);
          setFieldErrors(problems);
          setError("");
          if (Object.keys(problems).length) return;
          setBusy(true);
          const general = Object.fromEntries(
            generalSettingKeys.map((key) => [key, values[key]]),
          ) as Partial<BookingConfig>;
          void confirmAction("Salvează setările?", "Confirmă modificările de fidelizare și ale parcării. Tarifele nu se schimbă.")
            .then((accepted) => (accepted ? save(general) : null))
            .then((result) => {
              if (!result) return;
              setValues(result);
              setFieldErrors({});
            })
            .catch((e) => {
              const fields =
                e instanceof ApiFailure && e.fields ? e.fields : undefined;
              if (fields && Object.keys(fields).length) {
                const known = new Set([
                  "operatorPhone",
                  "privacyPolicyUrl",
                  "capacity",
                  "arrivalReminderMinutes",
                  "departureReminderMinutes",
                  ...(values.loyaltyVersion === 2
                    ? ["reservationsPerFreeDay"]
                    : ["pointsPerDay", "benefitThreshold", "benefitPercent"]),
                ]);
                const visible: Record<string, string> = {};
                const hidden: string[] = [];
                for (const [key, message] of Object.entries(fields)) {
                  if (known.has(key)) visible[key] = message;
                  else hidden.push(message);
                }
                setFieldErrors(visible);
                setError(
                  hidden.length
                    ? hidden.join(" ")
                    : Object.keys(visible).length
                      ? ""
                      : e instanceof Error
                        ? e.message
                        : "Setările nu au fost salvate.",
                );
              } else
                setError(
                  e instanceof Error ? e.message : "Setările nu au fost salvate.",
                );
            })
            .finally(() => setBusy(false));
        }}
      >
        <label>Telefon operator
          <input type="tel" maxLength={32} placeholder="+40…" value={values.operatorPhone ?? ""}
            className={fieldErrors.operatorPhone ? "invalid" : undefined}
            aria-invalid={!!fieldErrors.operatorPhone}
            onChange={e => edit({ operatorPhone: e.target.value })} />
          {fieldErrors.operatorPhone ? <span className="field-error" role="alert">{fieldErrors.operatorPhone}</span> : null}
        </label>
        <label>Politica de confidențialitate — URL
          <input type="text" inputMode="url" maxLength={2048} placeholder="https://…" value={values.privacyPolicyUrl ?? ""}
            className={fieldErrors.privacyPolicyUrl ? "invalid" : undefined}
            aria-invalid={!!fieldErrors.privacyPolicyUrl}
            onChange={e => edit({ privacyPolicyUrl: e.target.value })} />
          {fieldErrors.privacyPolicyUrl ? <span className="field-error" role="alert">{fieldErrors.privacyPolicyUrl}</span> : null}
        </label>
        <label>
          Număr total de locuri
          <input
            type="number"
            min={1}
            max={100000}
            className={fieldErrors.capacity ? "invalid" : undefined}
            aria-invalid={!!fieldErrors.capacity}
            {...adminNumberInput(values.capacity, (next) => edit({ capacity: next }))}
          />
          {fieldErrors.capacity ? <span className="field-error" role="alert">{fieldErrors.capacity}</span> : null}
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={values.requestsEnabled}
            onChange={(e) =>
              setValues({ ...values, requestsEnabled: e.target.checked })
            }
          />
          Permite cereri din aplicație, confirmate de personal
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={values.loyaltyEnabled}
            onChange={(e) =>
              setValues({ ...values, loyaltyEnabled: e.target.checked })
            }
          />
          Activează programul de fidelizare
        </label>
        <label>
          Program fidelizare
          <select
            value={values.loyaltyVersion || 1}
            disabled={config.loyaltyVersion === 2}
            onChange={(e) =>
              setValues({
                ...values,
                loyaltyVersion: Number(e.target.value) as 1 | 2,
              })
            }
          >
            <option value={1}>Program anterior</option>
            <option value={2}>
              Puncte pe rezervare și zile gratuite — pornire de la zero
            </option>
          </select>
        </label>
        {values.loyaltyVersion === 2 && (
          <label>
            Rezervări pentru o zi gratuită
            <input
              type="number"
              min={1}
              max={100}
              className={fieldErrors.reservationsPerFreeDay ? "invalid" : undefined}
              aria-invalid={!!fieldErrors.reservationsPerFreeDay}
              {...adminNumberInput(values.reservationsPerFreeDay, (next) =>
                edit({ reservationsPerFreeDay: next }),
              )}
            />
            {fieldErrors.reservationsPerFreeDay ? <span className="field-error" role="alert">{fieldErrors.reservationsPerFreeDay}</span> : null}
            <span>
              Zilele gratuite se scad automat din durata rezervării. Activarea
              arhivează soldul anterior; nu recalculează istoricul.
            </span>
          </label>
        )}
        <div className="form-grid">
          {(
            [
              ["pointsPerDay", "Puncte per zi achitată", 0, 10000],
              [
                "benefitThreshold",
                "Prag de puncte pentru beneficiu",
                1,
                1000000,
              ],
              ["benefitPercent", "Reducere (%)", 1, 100],
              [
                "arrivalReminderMinutes",
                "Memento sosire (minute înainte; 0 = oprit)",
                0,
                10080,
              ],
              [
                "departureReminderMinutes",
                "Memento plecare (minute înainte; 0 = oprit)",
                0,
                1440,
              ],
            ] as const
          )
            .filter(
              ([key]) =>
                values.loyaltyVersion !== 2 ||
                ![
                  "pointsPerDay",
                  "benefitThreshold",
                  "benefitPercent",
                ].includes(key),
            )
            .map(([key, title, min, max]) => (
              <label key={key}>
                {title}
                <input
                  type="number"
                  min={min}
                  max={max}
                  step="1"
                  className={fieldErrors[key] ? "invalid" : undefined}
                  aria-invalid={!!fieldErrors[key]}
                  {...adminNumberInput(values[key], (next) => edit({ [key]: next }))}
                />
                {fieldErrors[key] ? <span className="field-error" role="alert">{fieldErrors[key]}</span> : null}
              </label>
            ))}
        </div>
        <p className="cache-note">
          {values.loyaltyVersion === 2
            ? "1 punct la confirmarea unei rezervări asociate contului din aplicație. Ziua gratuită este rezervată la trimitere și consumată la confirmare. Anularea retrage punctul și restituie ziua. Schimbarea pragului se aplică rezervărilor noi; soldul se păstrează. O zi gratuită valorează prețul mediu pe zi al rezervării, din tabelul de tarife; reducerea metodei de plată se aplică apoi sumei rămase."
            : "Program anterior: punctele se acordă la încasare, în funcție de numărul de zile."}
        </p>
        {error ? (
          <div className="settings-alert">
            <p role="alert" className="error">
              {error}
            </p>
            <button
              type="button"
              className="button secondary"
              onClick={() =>
                void reload().then(() => {
                  setFieldErrors({});
                  setError("");
                })
              }
            >
              Reîncarcă setările
            </button>
          </div>
        ) : null}
        <button className="button primary" disabled={busy}>
          {busy ? "Se salvează…" : "Salvează setările"}
        </button>
      </form>
    </section>
  );
}
function CustomerEditor({
  customer,
  onClose,
  onSaved,
  onOpen,
  onBook,
  onDeleted,
  onBookingDeleted,
}: {
  customer: LoyaltyRecord;
  onClose: () => void;
  onSaved: (c: LoyaltyRecord) => void;
  onOpen: (id: string) => void;
  onBook: (customer: LoyaltyRecord) => void;
  onDeleted?: () => void;
  onBookingDeleted?: () => void;
}) {
  const confirmAction = useConfirmation();
  const dialog = useModal(),
    command = useCommand(),
    [cursor, setCursor] = useState(""),
    [historyRows, setHistoryRows] = useState<BookingRecord[]>([]),
    [ledgerCursor, setLedgerCursor] = useState(""),
    [ledgerRows, setLedgerRows] = useState<
      (AuditRecord & {
        delta?: number;
        pointsDelta?: number;
        after?: {
          points: number;
          available: number;
          reserved: number;
          debt: number;
        };
      })[]
    >([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [editProfile, setEditProfile] = useState<CustomerProfile | null>(null);
  async function openProfileEditor() {
    setBusy(true);
    setError("");
    try {
      setEditProfile(await loadCustomerProfileForEdit(customer.id));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Fișa clientului nu s-a încărcat.");
    } finally {
      setBusy(false);
    }
  }
  const history = useAdminResource<Page<BookingRecord>>(
      `/admin/customers/${customer.id}/bookings?cursor=${encodeURIComponent(cursor)}`,
    ),
    ledger = useAdminResource<
      Page<
        AuditRecord & {
          delta?: number;
          pointsDelta?: number;
          after?: {
            points: number;
            available: number;
            reserved: number;
            debt: number;
          };
        }
      >
    >(
      `/admin/customers/${customer.id}/ledger?cursor=${encodeURIComponent(ledgerCursor)}`,
    );
  useEffect(() => {
    if (history.data)
      setHistoryRows((old) =>
        cursor ? merge(old, history.data!.items) : history.data!.items,
      );
  }, [history.data, cursor]);
  useEffect(() => {
    if (ledger.data)
      setLedgerRows((old) =>
        ledgerCursor ? merge(old, ledger.data!.items) : ledger.data!.items,
      );
  }, [ledger.data, ledgerCursor]);
  return (
    <>
    <dialog
      ref={dialog}
      className="booking-dialog customer-editor"
      aria-labelledby="customer-title"
      onCancel={onClose}
    >
      <div className="dialog-head">
        <div>
          <h2 id="customer-title">{customer.name}</h2>
          <p>
            {customer.email || "fără email"} · {customer.phone} ·{" "}
            {customer.freeDays?.points ?? customer.points} puncte
          </p>
        </div>
        <button className="icon-button" aria-label="Închide" onClick={onClose}>
          <X />
        </button>
      </div>
      <div className="dialog-body customer-editor-layout">
        <div className="customer-editor-main">
        <button type="button" className="button primary" onClick={() => onBook(customer)}>
          Adaugă rezervare
        </button>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void openProfileEditor()}>
          Editează fișa clientului
        </button>
        {onDeleted && (
          <DeleteRecord resource="customers" id={customer.id} label={customer.name}
            disabled={busy} onDeleted={onDeleted} />
        )}
        {customer.freeDays && (
          <p>
            Progres: {customer.freeDays.progress} · Zile disponibile:{" "}
            {customer.freeDays.available} · Rezervate:{" "}
            {customer.freeDays.reserved} · Puncte de recuperat:{" "}
            {customer.freeDays.debt}
          </p>
        )}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (busy) return;
            const data = new FormData(event.currentTarget);
            setBusy(true);
            setError("");
            const points = Number(data.get("points"));
            const benefit = String(data.get("benefit"));
            const reason = String(data.get("reason"));
            void confirmAction("Salvează ajustarea de fidelizare?",
              `${customer.name} · ${points > 0 ? "+" : ""}${points} puncte · ${benefit === "grant" ? "acordă beneficiu" : benefit === "consume" ? "retrage beneficiu" : "păstrează beneficiul"} · ${reason}`)
              .then((accepted) => accepted ? command<{ loyalty: LoyaltyRecord }>(
              `/admin/customers/${customer.id}/loyalty-adjustments`,
              {
                expectedRevision: customer.revision,
                pointsDelta: points,
                benefitAction: benefit,
                reason,
              },
            ) : null)
              .then((result) => {
                if (!result) return;
                onSaved(result.loyalty);
                invalidateAdmin(["/ledger"]);
                void ledger.refresh();
              })
              .catch((e) => setError(e.message))
              .finally(() => setBusy(false));
          }}
        >
          <div className="form-grid">
            <label>
              Ajustare puncte (+ sau −)
              <input
                name="points"
                type="number"
                step="1"
                defaultValue="0"
                required
              />
            </label>
            <label>
              Beneficiu
              <select name="benefit">
                <option value="keep">Păstrează</option>
                <option value="grant">
                  {customer.freeDays
                    ? "Acordă o zi gratuită"
                    : "Acordă reducerea configurată"}
                </option>
                <option value="consume">
                  {customer.freeDays
                    ? "Retrage o zi disponibilă"
                    : "Marchează utilizat"}
                </option>
              </select>
            </label>
          </div>
          <label>
            Motivul ajustării
            <input name="reason" required minLength={3} maxLength={500} />
          </label>
          {error && (
            <p role="alert" className="error">
              {error}
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  void staffRequest<{ loyalty: LoyaltyRecord }>(
                    `/admin/customers/${customer.id}`,
                  )
                    .then((result) => {
                      onSaved(result.loyalty);
                      setError(
                        "Versiunea actuală a fost încărcată. Verifică ajustarea înainte de salvare.",
                      );
                    })
                    .catch((e) => setError(e.message))
                }
              >
                Reîncarcă versiunea actuală
              </button>
            </p>
          )}
          <button className="button primary" disabled={busy}>
            Salvează ajustarea
          </button>
        </form>
        </div>
        <section className="dialog-scroll-panel">
          <h3>Istoric rezervări</h3>
          <div className="activity-list">
          {historyRows.map((b) => (
            <div className="history-booking-row" key={b.id}>
              <button className="text-button" onClick={() => onOpen(b.id)}>
                {b.code} · {b.licensePlate} · {label(b)}
              </button>
              {onBookingDeleted && <DeleteRecord resource="bookings" id={b.id} label={`${b.code} · ${b.licensePlate}`}
                disabled={busy} onDeleted={onBookingDeleted} iconOnly />}
            </div>
          ))}
          {!historyRows.length && (
            <p className="empty">Nicio rezervare în istoric.</p>
          )}
          </div>
          {history.data?.nextCursor && (
            <button
              className="button secondary"
              onClick={() => setCursor(history.data!.nextCursor!)}
            >
              Încarcă mai multe
            </button>
          )}
        </section>
        <section className="dialog-scroll-panel">
          <h3>Istoric puncte</h3>
          <div className="activity-list">
          {ledgerRows.map((l) => (
            <p key={l.id}>
              {l.action} ·{" "}
              {l.after
                ? `${l.after.points} puncte · ${l.after.available} zile disponibile · ${l.after.reserved} rezervate · ${l.after.debt} de recuperat`
                : `${l.delta ?? l.pointsDelta ?? 0} puncte`}{" "}
              · {l.reason}
            </p>
          ))}
          {!ledgerRows.length && (
            <p className="empty">Nicio ajustare în istoric.</p>
          )}
          </div>
          {ledger.data?.nextCursor && (
            <button
              className="button secondary"
              onClick={() => setLedgerCursor(ledger.data!.nextCursor!)}
            >
              Încarcă mai multe ajustări
            </button>
          )}
        </section>
      </div>
    </dialog>
    {editProfile && (
      <EditCustomerProfile profile={editProfile} onClose={() => setEditProfile(null)}
        onSave={(details) => command(`/admin/customers/${customer.id}`, {
          details, customerRevision: editProfile.customerRevision, profileRevision: editProfile.profileRevision,
        }, "PATCH")}
        onSaved={({ customer: updated }) => {
          setEditProfile(null);
          onSaved(updated);
        }}
      />
    )}
    </>
  );
}
