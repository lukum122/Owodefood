import React, { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Send } from "lucide-react";

// Rider app: connect this rider account to their Telegram once, so they can
// take jobs straight from the riders' Telegram group with one tap.
function authHeaders(): Record<string, string> {
  const token = localStorage.getItem("fd_jwt_token") || "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Auth-Token": token };
}

export const RiderTelegramConnect: React.FC = () => {
  const [status, setStatus] = useState<{ enabled: boolean; rider: boolean; connected?: boolean; telegramName?: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    fetch("/api/rider-telegram/status", { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setStatus(d))
      .catch(() => {});

  useEffect(() => {
    load();
    // Coming back from Telegram: refresh to show "Connected".
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  if (!status || !status.enabled || !status.rider) return null;

  const connect = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/rider-telegram/connect", { method: "POST", headers: authHeaders() });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.url) throw new Error(d.error || "Couldn't create the link. Try again.");
      window.location.href = d.url; // opens Telegram; the rider presses Start
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm("Disconnect Telegram? You won't be able to take jobs from the Telegram group until you connect again.")) return;
    await fetch("/api/rider-telegram/disconnect", { method: "POST", headers: authHeaders() }).catch(() => {});
    load();
  };

  if (status.connected) {
    return (
      <div className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-sky-50 border border-sky-100 text-xs">
        <span className="flex items-center gap-2 font-bold text-sky-900">
          <CheckCircle2 className="w-4 h-4 text-sky-600" />
          Telegram connected{status.telegramName ? ` (${status.telegramName})` : ""} — take jobs from the riders' group.
        </span>
        <button onClick={disconnect} className="text-[11px] font-bold text-sky-700 underline shrink-0">Disconnect</button>
      </div>
    );
  }

  return (
    <div className="p-4 rounded-2xl bg-sky-50 border border-sky-100 space-y-2">
      <p className="text-xs font-black text-sky-900">Get jobs on Telegram</p>
      <p className="text-[11px] text-sky-800">
        Connect once, then tap <b>Take job</b> in the riders' Telegram group to take a delivery instantly.
      </p>
      <button
        onClick={connect}
        disabled={busy}
        className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#229ED9] text-white text-xs font-black disabled:opacity-60"
      >
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />} Connect Telegram
      </button>
      {error && <p className="text-[11px] font-bold text-red-600">{error}</p>}
    </div>
  );
};
