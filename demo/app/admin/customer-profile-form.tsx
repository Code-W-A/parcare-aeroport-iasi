"use client";

import { useRef, useState } from "react";
import { X } from "lucide-react";
import { billingOnly, detailErrors, emptyDetails, staffOptionalFields, type BillingDetails } from "../../lib/booking-details";
import {
  BUCHAREST_SECTORS,
  ROMANIAN_COUNTIES,
  isBucharestCounty,
  normalizeCounty,
} from "../../lib/romaniaLocations";
import { formatPlate, plateInput, plateKey, validPlate } from "../../lib/license-plate";
import type { CustomerProfile, CustomerProfileInput, LoyaltyRecord, SavedCar } from "../../lib/foundation-contracts";
import { useModal } from "./booking-dialog";
import { ApiFailure } from "../../lib/foundation";
import { useConfirmation } from "./confirmation";

const blankCar = (): SavedCar => ({ id: crypto.randomUUID(), plate: "", model: "", type: "" });
const billingFields = [
  ["address", "Adresă"], ["country", "Țară"], ["postalCode", "Cod poștal"],
] as const;
const companyFields = [
  ["company", "Denumire firmă"], ["companyVAT", "CUI / CIF"],
  ["companyReg", "Registrul Comerțului"], ["companyAddress", "Adresă firmă"],
] as const;

export function CustomerProfileForm({ initial, busy, onSave, onBack }: {
  initial?: CustomerProfile;
  busy: boolean;
  onSave: (input: CustomerProfileInput) => void | Promise<void>;
  onBack?: () => void;
}) {
  const [values, setValues] = useState<CustomerProfileInput>(() => {
    const cars = initial?.cars.length ? initial.cars : [blankCar()];
    const savedBilling = { ...billingOnly(emptyDetails()), ...initial?.savedBilling };
    return {
      firstName: initial?.firstName || "", lastName: initial?.lastName || "",
      email: initial?.email || "", phone: initial?.phone || "",
      savedBilling: { ...savedBilling, county: normalizeCounty(savedBilling.county) || "" },
      cars,
      preferredCarId: cars.some((car) => car.id === initial?.preferredCarId)
        ? initial!.preferredCarId! : cars[0].id,
    };
  });
  const [error, setError] = useState("");
  const confirm = useConfirmation();
  const [invalid, setInvalid] = useState<string[]>([]);
  const formRef = useRef<HTMLFormElement>(null);
  const billing = values.savedBilling;
  // The email identifies the app account, so a linked client keeps it.
  const optional = initial && initial.profileRevision !== null
    ? staffOptionalFields.filter((field) => field !== "email") : staffOptionalFields;
  const isOptional = (field: string) => optional.some((item) => item === field);

  function setBilling(patch: Partial<BillingDetails>) {
    setValues((old) => ({ ...old, savedBilling: { ...old.savedBilling, ...patch } }));
  }

  function changeCar(id: string, patch: Partial<SavedCar>) {
    setValues((old) => ({
      ...old, cars: old.cars.map((car) => car.id === id ? { ...car, ...patch } : car),
    }));
  }

  function removeCar(id: string) {
    setValues((old) => {
      const cars = old.cars.filter((car) => car.id !== id);
      return { ...old, cars, preferredCarId: old.preferredCarId === id ? cars[0].id : old.preferredCarId };
    });
  }

  return (
    <form ref={formRef} noValidate className="customer-picker-form" onSubmit={(event) => {
      event.preventDefault();
      if (busy) return;
      const cars = values.cars.map((car) => ({ ...car, plate: formatPlate(car.plate) }));
      const firstCar = cars[0];
      const details = {
        ...emptyDetails("", values.email.trim(), billing),
        firstName: values.firstName.trim(), lastName: values.lastName.trim(),
        carModel: firstCar.model.trim(), carType: firstCar.type.trim(),
      };
      const errors = detailErrors(details, optional);
      const invalidFields = Object.keys(errors);
      const phoneInvalid = !/^\+?[\d ()-]+$/.test(values.phone.trim()) || !/^\d{9,15}$/.test(values.phone.replace(/\D/g, ""));
      if (phoneInvalid) invalidFields.push("phone");
      const seen = new Map<string, number>();
      cars.forEach((car, index) => {
        if (!validPlate(car.plate)) invalidFields.push(`plate-${index}`);
        if (!car.model.trim()) invalidFields.push(`model-${index}`);
        if (!car.type.trim()) invalidFields.push(`type-${index}`);
        const key = plateKey(car.plate);
        if (key && seen.has(key)) invalidFields.push(`plate-${seen.get(key)}`, `plate-${index}`);
        seen.set(key, index);
      });
      setInvalid(invalidFields);
      if (invalidFields.length) {
        setError(Object.values(errors)[0] || (phoneInvalid ? "Introdu un număr de telefon valid." : "Verifică datele mașinilor."));
        requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
        return;
      }
      setError("");
      const input = { ...values, firstName: details.firstName, lastName: details.lastName,
        email: details.email.toLowerCase(), phone: values.phone.trim(), savedBilling: billingOnly(details), cars };
      const summary = `${details.firstName} ${details.lastName} · ${cars.map((car) => car.plate).join(", ")}`;
      const question = input.email
        ? confirm(initial ? "Salvează modificările clientului?" : "Adaugă clientul?", summary)
        : confirm("Salvezi clientul fără email?", `${summary}. Dacă acest client își face cont în aplicație cu adresa lui de email, rezervările de aici nu îi vor fi asociate. Poți adăuga emailul mai târziu în fișa lui, dar înainte să își facă contul.`);
      void question.then((accepted) => { if (accepted) return onSave(input); });
    }}>
      {error && <div className="customer-validation-toast" role="alert">{error}<button type="button" aria-label="Închide notificarea" onClick={() => setError("")}>×</button></div>}
      <fieldset disabled={busy}>
        <legend>Date de contact</legend>
        <div className="form-grid">
          {([["firstName", "Prenume", "text"], ["lastName", "Nume", "text"],
            ["phone", "Telefon", "tel"], ["email", "Email", "email"]] as const).map(([field, label, type]) => (
            <label key={field}>{label}{isOptional(field) ? " (opțional)" : ""}
              <input required={!isOptional(field)} aria-invalid={invalid.includes(field)} type={type} value={values[field]} onChange={(event) => {
                const value = event.target.value;
                setValues((old) => ({ ...old, [field]: value }));
              }} />
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Date de facturare</legend>
        <div className="form-grid">
          <label>Facturare
            <select aria-label="Facturare" value={billing.billingType} onChange={(e) => setBilling({ billingType: e.target.value as BillingDetails["billingType"] })}>
              <option value="individual">Persoană fizică</option>
              <option value="company">Firmă</option>
            </select>
          </label>
          {billingFields.map(([key, label]) => (
            <label key={key}>{label}{isOptional(key) || key === "postalCode" ? " (opțional)" : ""}<input required={!isOptional(key) && key !== "postalCode"} aria-invalid={invalid.includes(key)} value={billing[key]} onChange={(e) => setBilling({ [key]: e.target.value })} /></label>
          ))}
          <label>Județ (opțional)
            <select aria-label="Județ (opțional)" aria-invalid={invalid.includes("county")} value={billing.county} onChange={(e) => setBilling({ county: e.target.value, city: "" })}>
              <option value="">Selectează județul</option>
              {ROMANIAN_COUNTIES.map((county) => <option key={county}>{county}</option>)}
            </select>
          </label>
          {isBucharestCounty(billing.county) ? (
            <label>Sector (opțional)
              <select aria-label="Sector (opțional)" aria-invalid={invalid.includes("city")} value={billing.city} onChange={(e) => setBilling({ city: e.target.value })}>
                <option value="">Selectează sectorul</option>
                {BUCHAREST_SECTORS.map((sector) => <option key={sector}>{sector}</option>)}
              </select>
            </label>
          ) : <label>Localitate (opțional)<input aria-invalid={invalid.includes("city")} value={billing.city} onChange={(e) => setBilling({ city: e.target.value })} /></label>}
          {billing.billingType === "company" && companyFields.map(([key, label]) => (
            <label key={key}>{label}<input required aria-invalid={invalid.includes(key)} value={billing[key]} onChange={(e) => setBilling({ [key]: e.target.value })} /></label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={busy} className="customer-picker-form">
        <legend>Mașini</legend>
        {values.cars.map((car, index) => (
          <fieldset key={car.id}>
            <legend>Mașina {index + 1}</legend>
            <div className="form-grid">
              <label>Număr auto<input required aria-invalid={invalid.includes(`plate-${index}`)} value={car.plate} onBlur={() => changeCar(car.id, { plate: formatPlate(car.plate) })} onChange={(e) => changeCar(car.id, { plate: plateInput(e.target.value) })} /></label>
              <label>Model mașină<input required aria-invalid={invalid.includes(`model-${index}`)} maxLength={100} value={car.model} onChange={(e) => changeCar(car.id, { model: e.target.value })} /></label>
              <label>Tip mașină<input required aria-invalid={invalid.includes(`type-${index}`)} maxLength={100} value={car.type} onChange={(e) => changeCar(car.id, { type: e.target.value })} /></label>
            </div>
            <div className="actions customer-car-actions">
              <label><input type="radio" name="preferredCarId" checked={values.preferredCarId === car.id} onChange={() => setValues((old) => ({ ...old, preferredCarId: car.id }))} /> Mașină preferată</label>
              {values.cars.length > 1 && <button className="button secondary" type="button" onClick={() => removeCar(car.id)}>Elimină mașina</button>}
            </div>
          </fieldset>
        ))}
        <button className="button secondary" type="button" disabled={values.cars.length >= 50} onClick={() => {
          const car = blankCar();
          setValues((old) => ({ ...old, cars: [...old.cars, car] }));
        }}>Adaugă mașină</button>
      </fieldset>
      <div className="actions">
        <button className="button primary" disabled={busy}>{busy ? "Se salvează…" : "Salvează clientul"}</button>
        {onBack && <button type="button" className="button secondary" disabled={busy} onClick={onBack}>Înapoi la căutare</button>}
      </div>
    </form>
  );
}

export function EditCustomerProfile({ profile, onClose, onSave, onSaved }: {
  profile: CustomerProfile;
  onClose: () => void;
  onSave: (details: CustomerProfileInput) => Promise<{ customer: LoyaltyRecord; profile: CustomerProfile }>;
  onSaved: (result: { customer: LoyaltyRecord; profile: CustomerProfile }) => void;
}) {
  const dialog = useModal();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <dialog ref={dialog} className="customer-picker customer-picker-directory" aria-labelledby="edit-customer-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
      <div className="dialog-head">
        <h2 id="edit-customer-title">Editează fișa clientului</h2>
        <button className="icon-button" type="button" aria-label="Închide" disabled={busy} onClick={onClose}><X size={20} /></button>
      </div>
      <div className="dialog-body">
        {error && <p className="notice" role="alert">{error}</p>}
        <CustomerProfileForm initial={profile} busy={busy} onSave={async (details) => {
          setBusy(true);
          setError("");
          try {
            onSaved(await onSave(details));
          } catch (e) {
            const field = e instanceof ApiFailure && Object.values(e.fields || {})[0];
            setError(field || (e instanceof Error ? e.message : "Fișa nu a putut fi salvată."));
          } finally {
            setBusy(false);
          }
        }} />
      </div>
    </dialog>
  );
}
