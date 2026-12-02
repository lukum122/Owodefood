import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Loader2, MessageSquarePlus } from "lucide-react";
import { chatApi } from "./chatApi";
import { useDatabase } from "../context/DatabaseContext";

// Admin/staff: start (or reopen) a support chat with a customer, restaurant
// or rider, then jump to it in the Support inbox. Their app shows it as a
// support chat and beeps when the first message arrives.
export const MessageUserButton: React.FC<{
  userId?: string | null;
  role: "customer" | "vendor" | "rider";
  label?: string;
  orderId?: string;
  className?: string;
}> = ({ userId, role, label, orderId, className }) => {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (!userId) return null;
  const go = async () => {
    setBusy(true);
    try {
      const r = await chatApi.startSupport(userId, role, orderId);
      navigate(`/admin/support?thread=${encodeURIComponent(r.threadId)}`);
    } catch (e: any) {
      window.alert(e?.message || "Couldn't start the chat.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      onClick={go}
      disabled={busy}
      className={className || "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-gray-200 text-[11px] font-bold text-gray-700 hover:bg-gray-50 disabled:opacity-50 cursor-pointer"}
    >
      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MessageSquarePlus className="w-3.5 h-3.5" />}
      {label || `Message ${role === "vendor" ? "restaurant" : role}`}
    </button>
  );
};

// The three "Message …" buttons for one order (admin order details).
export const OrderMessageButtons: React.FC<{ order: any }> = ({ order }) => {
  const { vendors, riders } = useDatabase() as any;
  const vendorUserId = (vendors || []).find((v: any) => v.id === order?.vendorId)?.userId;
  const riderUserId = order?.riderId ? (riders || []).find((r: any) => r.id === order.riderId)?.userId : null;
  if (!order) return null;
  return (
    <div className="flex flex-wrap gap-2">
      <MessageUserButton userId={order.customerId} role="customer" orderId={order.id} />
      <MessageUserButton userId={vendorUserId} role="vendor" orderId={order.id} />
      <MessageUserButton userId={riderUserId} role="rider" orderId={order.id} />
    </div>
  );
};
