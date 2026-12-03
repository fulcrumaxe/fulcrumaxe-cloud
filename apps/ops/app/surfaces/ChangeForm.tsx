"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export interface ChangeFormProps {
  scope: "environment" | "account";
  /** Required for `account`. */
  accountId?: string;
  surfaceKey: string;
  /** A name for the person to read: the form's labels and messages never show the key. */
  surfaceLabel: string;
  /** Whether a setting exists at this level, so "Clear setting" is offered only when there is one. */
  hasSetting: boolean;
}

const MESSAGES: Record<string, string> = {
  reason_required: "Give a reason. Every change needs one.",
  reason_too_long: "That reason is too long (1000 characters at most).",
  engine_always_on: "The engine workspace is always on.",
  unknown_account: "No account has that id.",
  unauthenticated: "You are signed out. Sign in again.",
};

/** One surface's change form: a required reason and the buttons that apply. The server re-checks everything; this only carries the request. */
export function ChangeForm({ scope, accountId, surfaceKey, surfaceLabel, hasSetting }: ChangeFormProps) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function send(action: "set" | "clear", state?: "on" | "off") {
    if (reason.trim() === "") {
      setMessage(MESSAGES.reason_required!);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/surfaces/${scope}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ surfaceKey, action, ...(state ? { state } : {}), reason, ...(scope === "account" ? { accountId } : {}) }),
      });
      if (res.ok) {
        setReason("");
        router.refresh();
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setMessage((body.error && MESSAGES[body.error]) || "That change was not made. Try again.");
      }
    } catch {
      // fx-swallow-ok: a request that never arrived changed nothing; the message below tells the person
      setMessage("That change was not made. Check the connection and try again.");
    }
    setBusy(false);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
  }

  return (
    <form onSubmit={onSubmit}>
      <label>
        Reason for changing {surfaceLabel}{" "}
        <input type="text" value={reason} maxLength={1000} required onChange={(e) => setReason(e.target.value)} disabled={busy} />
      </label>{" "}
      <button type="button" disabled={busy} onClick={() => send("set", "on")}>
        Turn on
      </button>{" "}
      <button type="button" disabled={busy} onClick={() => send("set", "off")}>
        Turn off
      </button>
      {hasSetting ? (
        <>
          {" "}
          <button type="button" disabled={busy} onClick={() => send("clear")}>
            Clear setting
          </button>
        </>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
    </form>
  );
}
