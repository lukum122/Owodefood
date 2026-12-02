// RIDERS' TELEGRAM BOT
// ---------------------------------------------------------------------------
// A separate bot (not the admin order-alert bot) that posts every job that
// is READY for pickup into the riders' Telegram group, with a "Take job"
// button. Every approved rider who has connected their Telegram can take it.
//
// Taking a job from Telegram goes through EXACTLY the same server path as
// tapping "Accept" in the rider app (/api/sync/save ORDER_UPSERT, made on
// the rider's behalf), so every rule is the same: one rider per job (locked
// atomically here first), the delivery code, the customer's "on the way"
// alert, live updates to the app, the data-version bump.
//
// .env settings (all optional -- without them nothing is sent):
//   TELEGRAM_RIDER_BOT_TOKEN       token from @BotFather for the riders' bot
//   TELEGRAM_RIDER_BOT_USERNAME    e.g. OwodeRidersBot (no @)
//   TELEGRAM_RIDER_GROUP_CHAT_ID   the riders' group id (send /groupid in the group)
//   PUBLIC_APP_URL                 defaults to https://food.owode.ng

import crypto from "crypto";
import jwt from "jsonwebtoken";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/index.ts";
import {
  appNotifications, orders, riderTelegramCodes, riderTelegramLinks, riders, telegramJobPosts, users, vendors,
} from "../db/schema.ts";
import { riderEarningFor } from "./extras.ts";

const TOKEN = () => process.env.TELEGRAM_RIDER_BOT_TOKEN || "";
const BOT_USERNAME = () => (process.env.TELEGRAM_RIDER_BOT_USERNAME || "").replace(/^@/, "");
const GROUP_ID = () => process.env.TELEGRAM_RIDER_GROUP_CHAT_ID || "";
const APP_URL = () => (process.env.PUBLIC_APP_URL || "https://food.owode.ng").replace(/\/+$/, "");
// Telegram sends this back on every webhook call, so only Telegram can
// reach the webhook. Derived from the token: nothing extra to configure.
const WEBHOOK_SECRET = () => crypto.createHash("sha256").update("owode-riders:" + TOKEN()).digest("hex").slice(0, 48);

const esc = (t: any) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const naira = (n: number) => `₦${Math.round(n || 0).toLocaleString()}`;
const short = (id: string) => String(id || "").substring(0, 8);

interface Deps {
  port: string | number;
  jwtSecret: string;
  io: any;
  sendPushToUsers: (ids: string[], data: { title: string; body: string; url?: string; tag?: string; urgent?: boolean }) => Promise<void> | void;
}
let deps: Deps | null = null;

export function riderBotEnabled() {
  return !!TOKEN() && !!GROUP_ID();
}

async function tg(method: string, body: any): Promise<any> {
  if (!TOKEN()) return null;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN()}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!j.ok) console.error(`[riders-bot] ${method} failed:`, j?.description || r.status);
    return j;
  } catch (e) {
    console.error(`[riders-bot] ${method} error:`, e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Job posts
// ---------------------------------------------------------------------------
function isOpenJob(o: any) {
  return !o.riderId && (o.status === "ready" || (o.orderType === "receipt_pickup" && o.status === "pending"));
}

async function jobText(o: any, footer?: string) {
  const vendor = o.vendorId ? (await db.select().from(vendors).where(eq(vendors.id, o.vendorId)).limit(1))[0] as any : null;
  const earn = await riderEarningFor(o).catch(() => o.deliveryFee || 0);
  const isReceipt = o.orderType === "receipt_pickup";
  const lines = [
    `${isReceipt ? "🧾 <b>RECEIPT PICKUP</b>" : "🛵 <b>NEW JOB</b>"} — you earn <b>${naira(earn)}</b>`,
    `🍽 <b>Pickup:</b> ${esc(o.vendorName || vendor?.name || "Restaurant")}${vendor?.address ? ` — ${esc(vendor.address)}` : ""}`,
    `📍 <b>Deliver to:</b> ${esc(o.deliveryAddress || "See app")}`,
    `🔖 Order #${esc(short(o.id))}${o.batchDate ? ` · Batch ${esc(o.batchDate)} ${esc(o.batchTime || "")}` : ""}`,
  ];
  if (footer) lines.push("", footer);
  return lines.join("\n");
}

function jobKeyboard(orderId: string) {
  return {
    inline_keyboard: [
      [{ text: "✅ Take job", callback_data: `take:${orderId}` }],
      [{ text: "📱 Open rider app", url: `${APP_URL()}/rider/dashboard` }],
    ],
  };
}

/** Post a job that just became available. Safe to call more than once. */
export async function postJobToRiders(order: any) {
  try {
    if (!riderBotEnabled() || !order?.id || !isOpenJob(order)) return;
    const existing = (await db.select().from(telegramJobPosts).where(eq(telegramJobPosts.orderId, order.id)).limit(1))[0] as any;
    if (existing && !existing.closedAt) return; // already posted and still open
    const sent = await tg("sendMessage", {
      chat_id: GROUP_ID(), text: await jobText(order), parse_mode: "HTML",
      reply_markup: jobKeyboard(order.id), disable_web_page_preview: true,
    });
    const msgId = sent?.result?.message_id;
    if (!msgId) return;
    const row = { orderId: order.id, chatId: String(GROUP_ID()), messageId: msgId, postedAt: new Date().toISOString(), closedAt: null, closedNote: null };
    await db.insert(telegramJobPosts).values(row as any)
      .onConflictDoUpdate({ target: telegramJobPosts.orderId, set: { chatId: row.chatId, messageId: msgId, postedAt: row.postedAt, closedAt: null, closedNote: null } as any });
  } catch (e) {
    console.error("[riders-bot] post job failed:", e);
  }
}

/** Order no longer open (taken in the app/Telegram, cancelled, assigned by admin): update the post. */
export async function closeJobPost(order: any) {
  try {
    if (!TOKEN() || !order?.id) return;
    const post = (await db.select().from(telegramJobPosts).where(eq(telegramJobPosts.orderId, order.id)).limit(1))[0] as any;
    if (!post || post.closedAt) return;
    if (isOpenJob(order)) return;
    const note = order.riderId
      ? `✅ <b>Taken by ${esc(order.riderName || "a rider")}</b>`
      : order.status === "cancelled" ? "❌ <b>Cancelled</b>" : "⏸ <b>No longer available</b>";
    // Close it atomically: the app's save path and the Telegram tap can
    // both get here, and the group must only hear about it once.
    const claimed = await db.update(telegramJobPosts).set({ closedAt: new Date().toISOString(), closedNote: note } as any)
      .where(and(eq(telegramJobPosts.orderId, order.id), isNull(telegramJobPosts.closedAt)))
      .returning({ orderId: telegramJobPosts.orderId });
    if (claimed.length === 0) return;
    await tg("editMessageText", {
      chat_id: post.chatId, message_id: post.messageId, parse_mode: "HTML",
      text: await jobText(order, note), disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [] },
    });
    // An edit doesn't ping anyone's phone -- a short reply does, so every
    // rider knows the job is gone.
    const plain = order.riderId
      ? `✅ Job #${esc(short(order.id))} taken by <b>${esc(order.riderName || "a rider")}</b>`
      : order.status === "cancelled" ? `❌ Job #${esc(short(order.id))} was cancelled` : `⏸ Job #${esc(short(order.id))} is no longer available`;
    await tg("sendMessage", {
      chat_id: post.chatId, text: plain, parse_mode: "HTML",
      reply_parameters: { message_id: post.messageId, allow_sending_without_reply: true },
    });
  } catch (e) {
    console.error("[riders-bot] close post failed:", e);
  }
}

// ---------------------------------------------------------------------------
// Taking a job from Telegram
// ---------------------------------------------------------------------------
async function takeJob(orderId: string, rider: any): Promise<{ ok: boolean; message: string; order?: any }> {
  if (!deps) return { ok: false, message: "Not ready yet, try again in a moment." };
  if (rider.status !== "approved") return { ok: false, message: "Your rider account isn't approved yet." };

  // 1) Lock the job for this rider atomically: only one rider can win.
  const locked = await db.update(orders)
    .set({ riderId: rider.id, riderName: rider.name } as any)
    .where(and(
      eq(orders.id, orderId), isNull(orders.riderId),
      or(eq(orders.status, "ready"), and(eq(orders.orderType, "receipt_pickup"), eq(orders.status, "pending"))),
    ))
    .returning();
  if (locked.length === 0) {
    const now = (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0] as any;
    if (!now) return { ok: false, message: "This order no longer exists." };
    if (now.riderId === rider.id) return { ok: true, message: "This job is already yours.", order: now };
    if (now.riderId) return { ok: false, message: `Already taken by ${now.riderName || "another rider"}.` };
    if (now.status === "cancelled") return { ok: false, message: "This order was cancelled." };
    return { ok: false, message: "This order isn't ready for pickup any more." };
  }

  // 2) Then make it "out for delivery" through the app's own save path, as
  //    this rider -- delivery code, customer alerts, live updates, all the same.
  const u = (await db.select().from(users).where(eq(users.id, rider.userId)).limit(1))[0] as any;
  const token = jwt.sign({ id: u.id, role: u.role, roles: u.roles, email: u.email }, deps.jwtSecret, { expiresIn: "5m" });
  const payload = { ...locked[0], riderId: rider.id, riderName: rider.name, status: "out_for_delivery" };
  let ok = false;
  let err = "";
  try {
    const r = await fetch(`http://127.0.0.1:${deps.port}/api/sync/save`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ type: "ORDER_UPSERT", payload }),
    });
    const j: any = await r.json().catch(() => ({}));
    ok = r.ok && j.success !== false;
    err = j?.error || "";
  } catch (e: any) {
    err = e?.message || "network error";
  }
  if (!ok) {
    // Undo the lock so another rider can take it.
    await db.update(orders).set({ riderId: null, riderName: null } as any)
      .where(and(eq(orders.id, orderId), eq(orders.riderId, rider.id), sql`${orders.status} IN ('ready','pending')`));
    console.error("[riders-bot] take job save failed:", err);
    return { ok: false, message: "Couldn't take the job. Please try again or use the app." };
  }

  const order = (await db.select().from(orders).where(eq(orders.id, orderId)).limit(1))[0] as any;

  // 3) The in-app notifications the rider app normally adds itself.
  const vendor = order.vendorId ? (await db.select().from(vendors).where(eq(vendors.id, order.vendorId)).limit(1))[0] as any : null;
  const now = new Date().toISOString();
  const notes = [
    { userId: order.customerId, title: "Rider Assigned! 🚴", message: `Rider ${rider.name} has accepted your order #${order.id} and is out for delivery!`, type: "delivery" },
    ...(vendor?.userId ? [{ userId: vendor.userId, title: "Rider on the way 🛵", message: `Rider ${rider.name} is picking up order #${order.id}.`, type: "delivery" }] : []),
  ];
  for (const n of notes) {
    if (!n.userId) continue;
    const row = { id: `notif-${Date.now().toString(36)}${crypto.randomBytes(4).toString("hex")}`, ...n, read: false, createdAt: now, relatedId: order.id };
    try {
      await db.insert(appNotifications).values(row as any);
      deps.io.to(n.userId).emit("sync_update", { type: "NOTIFICATION_CREATE", payload: row });
    } catch { /* best effort */ }
  }
  return { ok: true, message: "✅ The job is yours! Details sent to you privately.", order };
}

async function riderForTelegramUser(tgUserId: number): Promise<any | null> {
  const link = (await db.select().from(riderTelegramLinks).where(eq(riderTelegramLinks.telegramUserId, String(tgUserId))).limit(1))[0] as any;
  if (!link) return null;
  return (await db.select().from(riders).where(eq(riders.id, link.riderId)).limit(1))[0] || null;
}

async function dmJobDetails(chatId: number, o: any) {
  const lines = [
    `✅ <b>Job #${esc(short(o.id))} is yours</b>`,
    "",
    `🍽 <b>Pick up at:</b> ${esc(o.vendorName)}`,
    `📍 <b>Deliver to:</b> ${esc(o.deliveryAddress || "See app")}`,
    o.customerName ? `👤 <b>Customer:</b> ${esc(o.customerName)}${o.customerPhone ? ` — ${esc(o.customerPhone)}` : ""}` : "",
    "",
    "Ask the customer for their <b>delivery code</b> when you hand over the food, and enter it in the app.",
  ].filter((l) => l !== null);
  await tg("sendMessage", {
    chat_id: chatId, text: lines.join("\n"), parse_mode: "HTML", disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: "📱 Open my deliveries", url: `${APP_URL()}/rider/deliveries` }]] },
  });
}

// ---------------------------------------------------------------------------
// Connecting a rider's Telegram account
// ---------------------------------------------------------------------------
async function useLinkCode(code: string, from: any): Promise<string> {
  const row = (await db.select().from(riderTelegramCodes).where(eq(riderTelegramCodes.code, code)).limit(1))[0] as any;
  if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
    return "That link has expired. Open the rider app and tap <b>Connect Telegram</b> again.";
  }
  const rider = (await db.select().from(riders).where(eq(riders.id, row.riderId)).limit(1))[0] as any;
  if (!rider) return "Rider account not found.";
  const tgId = String(from.id);
  const name = [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "";
  // One Telegram account <-> one rider.
  await db.delete(riderTelegramLinks).where(or(eq(riderTelegramLinks.telegramUserId, tgId), eq(riderTelegramLinks.riderId, rider.id)));
  await db.insert(riderTelegramLinks).values({
    telegramUserId: tgId, riderId: rider.id, userId: rider.userId, telegramName: name.slice(0, 80), linkedAt: new Date().toISOString(),
  } as any);
  await db.delete(riderTelegramCodes).where(eq(riderTelegramCodes.code, code));
  return `✅ Connected! You're <b>${esc(rider.name)}</b>.\n\nWhen a job is posted in the riders' group, tap <b>Take job</b> and it's yours.`;
}

// Second way to connect, without the app: the rider shares their OWN
// Telegram phone number and we match it to their rider account.
const last10 = (p: string) => String(p || "").replace(/\D/g, "").slice(-10);
async function linkByPhone(msg: any): Promise<string> {
  const c = msg.contact;
  if (!c || c.user_id !== msg.from.id) return "Please share <b>your own</b> number using the button below.";
  const digits = last10(c.phone_number);
  if (digits.length < 10) return "That number doesn't look right. Please use the rider app → Dashboard → <b>Connect Telegram</b> instead.";
  const matches: any[] = await db.select().from(riders)
    .where(sql`right(regexp_replace(${riders.phone}, '[^0-9]', '', 'g'), 10) = ${digits}`).limit(3);
  if (matches.length === 0) {
    return "We couldn't find a rider account with this phone number. Make sure the number on your rider account is the same as your Telegram number, or use the rider app → Dashboard → <b>Connect Telegram</b>.";
  }
  if (matches.length > 1) return "More than one account uses this number. Please connect from the rider app → Dashboard → <b>Connect Telegram</b>.";
  const rider = matches[0];
  const tgId = String(msg.from.id);
  const name = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(" ") || msg.from.username || "";
  await db.delete(riderTelegramLinks).where(or(eq(riderTelegramLinks.telegramUserId, tgId), eq(riderTelegramLinks.riderId, rider.id)));
  await db.insert(riderTelegramLinks).values({
    telegramUserId: tgId, riderId: rider.id, userId: rider.userId, telegramName: name.slice(0, 80), linkedAt: new Date().toISOString(),
  } as any);
  return `✅ Connected! You're <b>${esc(rider.name)}</b>.${rider.status !== "approved" ? "\n\n⚠️ Your rider account isn't approved yet, so you can't take jobs until admin approves it." : "\n\nWhen a job is posted in the riders' group, tap <b>Take job</b> and it's yours."}`;
}

// ---------------------------------------------------------------------------
// Routes + webhook
// ---------------------------------------------------------------------------
export function registerRiderTelegram(app: any, d: Deps & { verifyTokenOptional: any }) {
  deps = d;

  // Rider app: status + one-time connect link.
  app.get("/api/rider-telegram/status", d.verifyTokenOptional, async (req: any, res: any) => {
    if (!req.user) return res.status(401).json({ error: "Please log in." });
    const rider = (await db.select().from(riders).where(eq(riders.userId, req.user.id)).limit(1))[0] as any;
    if (!rider) return res.json({ enabled: riderBotEnabled(), rider: false });
    const link = (await db.select().from(riderTelegramLinks).where(eq(riderTelegramLinks.riderId, rider.id)).limit(1))[0] as any;
    res.json({ enabled: riderBotEnabled() && !!BOT_USERNAME(), rider: true, connected: !!link, telegramName: link?.telegramName || null });
  });

  app.post("/api/rider-telegram/connect", d.verifyTokenOptional, async (req: any, res: any) => {
    if (!req.user) return res.status(401).json({ error: "Please log in." });
    if (!BOT_USERNAME() || !TOKEN()) return res.status(400).json({ error: "The riders' Telegram bot isn't set up yet." });
    const rider = (await db.select().from(riders).where(eq(riders.userId, req.user.id)).limit(1))[0] as any;
    if (!rider) return res.status(403).json({ error: "No rider account." });
    const code = crypto.randomBytes(12).toString("hex");
    await db.delete(riderTelegramCodes).where(eq(riderTelegramCodes.riderId, rider.id));
    await db.insert(riderTelegramCodes).values({
      code, riderId: rider.id, userId: rider.userId, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    } as any);
    res.json({ url: `https://t.me/${BOT_USERNAME()}?start=${code}` });
  });

  app.post("/api/rider-telegram/disconnect", d.verifyTokenOptional, async (req: any, res: any) => {
    if (!req.user) return res.status(401).json({ error: "Please log in." });
    await db.delete(riderTelegramLinks).where(eq(riderTelegramLinks.userId, req.user.id));
    res.json({ success: true });
  });

  // Telegram -> us.
  app.post("/api/telegram/riders/webhook", async (req: any, res: any) => {
    if (!TOKEN() || req.headers["x-telegram-bot-api-secret-token"] !== WEBHOOK_SECRET()) return res.sendStatus(403);
    res.sendStatus(200); // answer Telegram straight away; work continues below
    const update = req.body || {};
    try {
      // "Take job" button
      if (update.callback_query) {
        const cq = update.callback_query;
        const data = String(cq.data || "");
        if (!data.startsWith("take:")) return void tg("answerCallbackQuery", { callback_query_id: cq.id });
        const orderId = data.slice(5);
        const rider = await riderForTelegramUser(cq.from.id);
        if (!rider) {
          // Not connected yet: open a private chat with the bot that explains how.
          return void tg("answerCallbackQuery", BOT_USERNAME()
            ? { callback_query_id: cq.id, url: `https://t.me/${BOT_USERNAME()}?start=howto` }
            : { callback_query_id: cq.id, text: "Connect your Telegram first: rider app → Dashboard → Connect Telegram.", show_alert: true });
        }
        const result = await takeJob(orderId, rider);
        await tg("answerCallbackQuery", { callback_query_id: cq.id, text: result.message, show_alert: !result.ok });
        if (result.ok && result.order) {
          await closeJobPost(result.order);
          await dmJobDetails(cq.from.id, result.order);
        }
        return;
      }

      // Messages: /start <code>, /start howto, /groupid
      const msg = update.message;
      if (msg?.contact && msg.chat?.type === "private") {
        return void tg("sendMessage", { chat_id: msg.chat.id, text: await linkByPhone(msg), parse_mode: "HTML", reply_markup: { remove_keyboard: true } });
      }
      if (!msg?.text) return;
      const text = String(msg.text).trim();
      if (/^\/groupid(@\w+)?$/i.test(text)) {
        return void tg("sendMessage", { chat_id: msg.chat.id, text: `This chat's ID is: <code>${msg.chat.id}</code>\nPut it in the server's .env as TELEGRAM_RIDER_GROUP_CHAT_ID`, parse_mode: "HTML" });
      }
      if (msg.chat?.type !== "private") return; // the bot doesn't chat in the group
      const m = text.match(/^\/start(?:\s+(\S+))?/);
      if (m && m[1] && m[1] !== "howto") {
        return void tg("sendMessage", { chat_id: msg.chat.id, text: await useLinkCode(m[1], msg.from), parse_mode: "HTML" });
      }
      const linked = await riderForTelegramUser(msg.from.id);
      if (linked) {
        return void tg("sendMessage", {
          chat_id: msg.chat.id, parse_mode: "HTML",
          text: `You're connected as <b>${esc(linked.name)}</b>. New jobs are posted in the riders' group — tap <b>Take job</b> to take one.`,
        });
      }
      await tg("sendMessage", {
        chat_id: msg.chat.id, parse_mode: "HTML", disable_web_page_preview: true,
        text: "👋 To take jobs from Telegram, connect your rider account once.\n\n<b>Easiest:</b> tap <b>📱 Share my phone number</b> below. It must be the same number as on your rider account.\n\n<b>Or:</b> open the Owode Food app as a rider → Dashboard → <b>Connect Telegram</b>.",
        reply_markup: { keyboard: [[{ text: "📱 Share my phone number", request_contact: true }]], one_time_keyboard: true, resize_keyboard: true },
      });
    } catch (e) {
      console.error("[riders-bot] webhook error:", e);
    }
  });
}

/** Point the riders' bot at our webhook (run once at startup). */
export async function setupRiderBotWebhook() {
  if (!TOKEN()) {
    console.log("[riders-bot] TELEGRAM_RIDER_BOT_TOKEN not set -- riders' Telegram bot is off.");
    return;
  }
  const url = `${APP_URL()}/api/telegram/riders/webhook`;
  const r = await tg("setWebhook", { url, secret_token: WEBHOOK_SECRET(), allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
  if (r?.ok) console.log(`[riders-bot] webhook set: ${url}${GROUP_ID() ? "" : " (TELEGRAM_RIDER_GROUP_CHAT_ID not set yet -- send /groupid in the riders' group)"}`);
}
