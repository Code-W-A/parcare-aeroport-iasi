"use client";
import { useState, type ChangeEvent, type FocusEvent, type FormEvent } from "react";
import { ApiFailure } from "../../lib/foundation";
import type { BookingConfig } from "../../lib/foundation-contracts";
import {
  MAX_TARIFF_BANI,
  TARIFF_TABLE_DAYS,
  daysLabel,
  listPriceBani,
  percentOfBani,
  priceTableProblems,
} from "../../lib/tariff";
import { useConfirmation } from "./confirmation";
import { currency } from "./data";

/** Settings this tab owns; the other settings tab never sends them changed. */
export type TariffFields = Pick<
  BookingConfig,
  "priceTableBani" | "dailyRateBani" | "onlineDiscountPercent" | "atParkingDiscountPercent"
>;
type Props = {
  config: BookingConfig;
  save: (patch: TariffFields) => Promise<BookingConfig>;
  reload: () => Promise<void>;
};
/** Stays shown after the table, priced by its extra-day rule. */
const LONGER_STAYS = [31, 45, 60];

const leiText = (bani: number) =>
  bani % 100 === 0 ? String(bani / 100) : (bani / 100).toFixed(2);
function parseLei(raw: string) {
  const text = raw.trim().replace(",", ".");
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
}
/** A saved table, or the daily rate laid out per day: the same prices until changed. */
function initialRows(config: BookingConfig) {
  if (config.priceTableBani?.length === TARIFF_TABLE_DAYS)
    return config.priceTableBani.map(leiText);
  return Array.from({ length: TARIFF_TABLE_DAYS }, (_, index) =>
    config.dailyRateBani > 0 ? leiText((index + 1) * config.dailyRateBani) : "",
  );
}
const money = (bani: number) => currency.format(bani / 100);
function percentValid(value: number | undefined) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}
function percentField(value: number | undefined, onChange: (next: number | undefined) => void) {
  return {
    value: value === undefined ? "" : String(value),
    onFocus: (event: FocusEvent<HTMLInputElement>) => event.target.select(),
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const raw = event.target.value;
      if (raw === "") onChange(undefined);
      else if (!Number.isNaN(Number(raw))) onChange(Number(raw));
    },
  };
}

export function TariffSettings({ config, save, reload }: Props) {
  const confirmAction = useConfirmation();
  const [rows, setRows] = useState(() => initialRows(config));
  const [online, setOnline] = useState<number | undefined>(config.onlineDiscountPercent ?? 0);
  const [atParking, setAtParking] = useState<number | undefined>(
    config.atParkingDiscountPercent ?? 0,
  );
  const [extraRaw, setExtraRaw] = useState(() =>
    config.dailyRateBani > 0 ? leiText(config.dailyRateBani) : "",
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  // Reloading helps only when the server refused the save (say, settings changed meanwhile).
  const [serverRefused, setServerRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const table = rows.map(parseLei);
  const complete = table.every((value): value is number => value !== null);
  const valid = complete && priceTableProblems(table).length === 0;
  const extraRate = parseLei(extraRaw);
  const extraValid = extraRate !== null && extraRate >= 1 && extraRate <= MAX_TARIFF_BANI;
  const tariff =
    valid && extraValid ? { dailyRateBani: extraRate, priceTableBani: table } : null;
  const onlinePercent = percentValid(online) ? online : null;
  const parkingPercent = percentValid(atParking) ? atParking : null;

  function editRow(index: number, raw: string) {
    setRows((current) => current.map((value, i) => (i === index ? raw : value)));
    setErrors((current) => {
      const next = { ...current };
      delete next[`day-${index + 1}`];
      delete next.table;
      return next;
    });
  }
  function problems() {
    const found: Record<string, string> = {};
    table.forEach((value, index) => {
      if (value === null)
        found[`day-${index + 1}`] = `Completează prețul pentru ${daysLabel(index + 1)}.`;
    });
    // Rows filled in are checked too, so every mistake shows at once; an empty row keeps
    // its own message, and the rows around it are compared only with filled ones.
    for (const problem of priceTableProblems(table)) {
      if (problem.day) found[`day-${problem.day}`] ||= problem.message;
      else found.table = problem.message;
    }
    if (!extraValid)
      found.dailyRateBani =
        extraRaw.trim() === ""
          ? `Completează prețul pe zi peste ${daysLabel(TARIFF_TABLE_DAYS)}.`
          : `Prețul pe zi peste ${daysLabel(TARIFF_TABLE_DAYS)} trebuie să fie între 0,01 și 1.000.000 lei.`;
    if (!percentValid(online))
      found.onlineDiscountPercent = "Reducerea online trebuie să fie un număr întreg între 0 și 100.";
    if (!percentValid(atParking))
      found.atParkingDiscountPercent = "Reducerea la parcare trebuie să fie un număr întreg între 0 și 100.";
    return found;
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const found = problems();
    setErrors(found);
    setError("");
    setServerRefused(false);
    if (Object.keys(found).length) {
      setError("Corectează valorile marcate înainte de salvare.");
      return;
    }
    const priceTableBani = table as number[];
    setBusy(true);
    try {
      const accepted = await confirmAction(
        "Salvează tarifele?",
        "Prețurile se aplică imediat ofertelor și rezervărilor noi din aplicație și din admin. Rezervările existente își păstrează prețul.",
      );
      if (!accepted) return;
      const saved = await save({
        priceTableBani,
        dailyRateBani: extraRate as number,
        onlineDiscountPercent: online,
        atParkingDiscountPercent: atParking,
      });
      setRows(initialRows(saved));
      setExtraRaw(leiText(saved.dailyRateBani));
      setOnline(saved.onlineDiscountPercent ?? 0);
      setAtParking(saved.atParkingDiscountPercent ?? 0);
      setErrors({});
    } catch (cause) {
      const fields = cause instanceof ApiFailure ? cause.fields || {} : {};
      const {
        priceTableBani: tableError,
        dailyRateBani,
        onlineDiscountPercent,
        atParkingDiscountPercent,
        ...other
      } = fields;
      setErrors({
        ...(tableError ? { table: tableError } : {}),
        ...(dailyRateBani ? { dailyRateBani } : {}),
        ...(onlineDiscountPercent ? { onlineDiscountPercent } : {}),
        ...(atParkingDiscountPercent ? { atParkingDiscountPercent } : {}),
      });
      const hidden = Object.values(other);
      setServerRefused(true);
      setError(
        hidden.length
          ? hidden.join(" ")
          : Object.keys(fields).length
            ? "Corectează valorile marcate înainte de salvare."
            : cause instanceof Error
              ? cause.message
              : "Tarifele nu au fost salvate.",
      );
    } finally {
      setBusy(false);
    }
  }

  const priced = (days: number) => {
    if (!tariff) return null;
    const list = listPriceBani(days, tariff);
    return {
      list,
      online: onlinePercent === null ? null : list - percentOfBani(list, onlinePercent),
      atParking: parkingPercent === null ? null : list - percentOfBani(list, parkingPercent),
    };
  };
  const cell = (bani: number | null | undefined) => (bani == null ? "—" : money(bani));

  return (
    <section className="panel">
      <h2>Tarife</h2>
      <form className="settings-form tariff-form" noValidate onSubmit={(event) => void submit(event)}>
        <p className="cache-note">
          Completează prețul total pentru fiecare durată, înainte de reduceri. O zi începută se
          plătește întreagă. Peste {daysLabel(TARIFF_TABLE_DAYS)}, fiecare zi în plus costă
          prețul pe zi completat mai jos.
          {config.priceTableBani?.length || !(config.dailyRateBani > 0)
            ? null
            : " Tabelul este precompletat cu tariful actual pe zi, deci clienții plătesc la fel până când salvezi alte prețuri."}
        </p>
        <div className="form-grid">
          {(
            [
              ["onlineDiscountPercent", "Reducere la plata online (%)", online, setOnline],
              ["atParkingDiscountPercent", "Reducere la plata la parcare (%)", atParking, setAtParking],
            ] as const
          ).map(([field, label, value, set]) => (
            <label key={field}>
              {label}
              <input
                type="number"
                min={0}
                max={100}
                step={1}
                className={errors[field] ? "invalid" : undefined}
                aria-invalid={!!errors[field]}
                {...percentField(value, (next) => {
                  set(next);
                  setErrors((current) => {
                    const rest = { ...current };
                    delete rest[field];
                    return rest;
                  });
                })}
              />
              {errors[field] ? <span className="field-error" role="alert">{errors[field]}</span> : null}
            </label>
          ))}
          <label>
            Preț pe zi peste {daysLabel(TARIFF_TABLE_DAYS)} (lei)
            <input
              type="number"
              min="0.01"
              max="1000000"
              step="0.01"
              inputMode="decimal"
              className={errors.dailyRateBani ? "invalid" : undefined}
              aria-invalid={!!errors.dailyRateBani}
              value={extraRaw}
              onFocus={(event) => event.target.select()}
              onChange={(event) => {
                setExtraRaw(event.target.value);
                setErrors((current) => {
                  const rest = { ...current };
                  delete rest.dailyRateBani;
                  return rest;
                });
              }}
            />
            {errors.dailyRateBani ? (
              <span className="field-error" role="alert">{errors.dailyRateBani}</span>
            ) : null}
          </label>
        </div>
        {errors.table ? <p className="field-error" role="alert">{errors.table}</p> : null}
        <div className="table-wrap tariff-table" role="region" aria-label="Tabel tarife" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th scope="col">Durată</th>
                <th scope="col">Preț total (lei)</th>
                <th scope="col">Preț pe zi</th>
                <th scope="col">Online{onlinePercent ? ` (−${onlinePercent}%)` : ""}</th>
                <th scope="col">La parcare{parkingPercent ? ` (−${parkingPercent}%)` : ""}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((raw, index) => {
                const days = index + 1;
                const message = errors[`day-${days}`];
                const value = table[index];
                const price = priced(days);
                return (
                  <tr key={days}>
                    <th scope="row">{daysLabel(days)}</th>
                    <td>
                      <input
                        type="number"
                        min="0.01"
                        max="1000000"
                        step="0.01"
                        inputMode="decimal"
                        aria-label={`Preț total pentru ${daysLabel(days)}, în lei`}
                        className={message ? "invalid" : undefined}
                        aria-invalid={!!message}
                        value={raw}
                        onFocus={(event) => event.target.select()}
                        onChange={(event) => editRow(index, event.target.value)}
                      />
                      {message ? <span className="field-error" role="alert">{message}</span> : null}
                    </td>
                    <td>{value !== null && value > 0 ? money(Math.round(value / days)) : "—"}</td>
                    <td>{cell(price?.online)}</td>
                    <td>{cell(price?.atParking)}</td>
                  </tr>
                );
              })}
              {LONGER_STAYS.map((days) => {
                const price = priced(days);
                return (
                  <tr key={days} className="tariff-longer">
                    <th scope="row">{daysLabel(days)}</th>
                    <td>{cell(price?.list)}</td>
                    <td>{price ? money(Math.round(price.list / days)) : "—"}</td>
                    <td>{cell(price?.online)}</td>
                    <td>{cell(price?.atParking)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="cache-note" role="status">
          {tariff
            ? `Peste ${daysLabel(TARIFF_TABLE_DAYS)}: + ${money(tariff.dailyRateBani)} pentru fiecare zi în plus. Ultimele trei rânduri sunt calculate automat.`
            : "Completează corect toate prețurile ca să vezi ce plătește clientul."}
        </p>
        {error ? (
          <div className="settings-alert">
            <p role="alert" className="error">{error}</p>
            {serverRefused ? (
              <button
                type="button"
                className="button secondary"
                onClick={() =>
                  void reload().then(() => {
                    setError("");
                    setServerRefused(false);
                  })
                }
              >
                Reîncarcă setările
              </button>
            ) : null}
          </div>
        ) : null}
        <button className="button primary" disabled={busy}>
          {busy ? "Se salvează…" : "Salvează tarifele"}
        </button>
      </form>
    </section>
  );
}
