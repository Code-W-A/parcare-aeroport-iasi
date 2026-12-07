"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

type Request = { title: string; detail: string; resolve: (confirmed: boolean) => void };
const ConfirmationContext = createContext<(title: string, detail: string) => Promise<boolean>>(
  async () => false,
);

export function ConfirmationProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<Request | null>(null);
  const pending = useRef<Request | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = useCallback((title: string, detail: string) => {
    if (pending.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const next = { title, detail, resolve };
      pending.current = next;
      setRequest(next);
    });
  }, []);
  function finish(result: boolean) {
    const current = pending.current;
    if (!current) return;
    pending.current = null;
    dialog.current?.close();
    setRequest(null);
    current.resolve(result);
  }
  useEffect(() => {
    if (request) dialog.current?.showModal();
  }, [request]);
  useEffect(() => () => {
    pending.current?.resolve(false);
    pending.current = null;
  }, []);
  return (
    <ConfirmationContext.Provider value={confirm}>
      {children}
      {request && (
        <dialog ref={dialog} aria-labelledby="confirmation-title" aria-describedby="confirmation-detail"
          onCancel={(event) => { event.preventDefault(); finish(false); }}>
          <div className="dialog-head"><h2 id="confirmation-title">{request.title}</h2></div>
          <div className="dialog-body">
            <p id="confirmation-detail">{request.detail}</p>
            <div className="actions">
              <button type="button" className="button secondary" autoFocus onClick={() => finish(false)}>Renunță</button>
              <button type="button" className="button primary" onClick={() => finish(true)}>Confirmă</button>
            </div>
          </div>
        </dialog>
      )}
    </ConfirmationContext.Provider>
  );
}
export const useConfirmation = () => useContext(ConfirmationContext);
