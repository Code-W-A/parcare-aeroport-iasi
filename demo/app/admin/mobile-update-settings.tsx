"use client";
import { useEffect, useState, type FormEvent } from "react";
import { staffRequest } from "../../lib/foundation";
import type { MobileUpdatePolicy, MobileUpdateRule } from "../../lib/foundation-contracts";
import { useConfirmation } from "./confirmation";
import { useToast } from "./toast";

const platforms = [
  ["ios", "iOS", "App Store", "https://apps.apple.com/ro/app/id…"],
  ["android", "Android", "Google Play", "https://play.google.com/store/apps/details?id=ro.parcareiasi.demo"],
] as const;

export function MobileUpdateSettings() {
  const confirm = useConfirmation();
  const toast = useToast();
  const [policy, setPolicy] = useState<MobileUpdatePolicy | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    staffRequest<{ policy: MobileUpdatePolicy }>("/mobile-update")
      .then(result => { if (active) setPolicy(result.policy); })
      .catch(() => { if (active) setError("Nu am putut încărca setările de actualizare."); });
    return () => { active = false; };
  }, [loadAttempt]);

  function edit(platform: "ios" | "android", patch: Partial<MobileUpdateRule>) {
    setPolicy(current => current && { ...current, [platform]: { ...current[platform], ...patch } });
    setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || busy) return;
    setBusy(true);
    setError("");
    try {
      if ((policy.ios.enabled || policy.android.enabled) && !await confirm(
        "Salvează regula de actualizare?",
        "Buildurile sub prag nu vor putea folosi aplicația. Verifică dacă actualizarea este disponibilă în magazin.",
      )) return;
      const result = await staffRequest<{ policy: MobileUpdatePolicy }>("/admin/mobile-update", "PUT", policy);
      setPolicy(result.policy);
      toast.show("Setările de actualizare au fost salvate.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Setările nu au fost salvate.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <h2>Actualizare aplicație</h2>
      {!policy ? (
        <div className="settings-form">
          {error ? <>
            <p role="alert">{error}</p>
            <button type="button" className="button secondary" onClick={() => {
              setError("");
              setLoadAttempt(attempt => attempt + 1);
            }}>Reîncearcă</button>
          </> : <p>Se încarcă setările…</p>}
        </div>
      ) : (
        <form className="settings-form" onSubmit={save}>
          {platforms.map(([platform, title, store, example]) => {
            const rule = policy[platform];
            return (
              <fieldset key={platform} className="settings-form mobile-update-platform" disabled={busy}>
                <legend>{title}</legend>
                <label className="checkbox-label">
                  <input type="checkbox" checked={rule.enabled} onChange={event => edit(platform, { enabled: event.target.checked })} />
                  Actualizare obligatorie
                </label>
                <label>
                  Build minim
                  <input value={rule.minimumBuild} required={rule.enabled} maxLength={32}
                    inputMode={platform === "android" ? "numeric" : "decimal"} placeholder="Ex. 12"
                    onChange={event => edit(platform, { minimumBuild: event.target.value })} />
                </label>
                <label>
                  Link {store}
                  <input type="url" value={rule.storeUrl} required={rule.enabled} maxLength={2048}
                    placeholder={example} onChange={event => edit(platform, { storeUrl: event.target.value })} />
                </label>
              </fieldset>
            );
          })}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div><button type="submit" className="button primary" disabled={busy}>{busy ? "Se salvează…" : "Salvează"}</button></div>
        </form>
      )}
    </section>
  );
}
