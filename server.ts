import "dotenv/config";
import express from "express";
import { isVendorOpen } from "./src/types.ts";
import path from "path";
import { db, runMigrations, pool } from "./src/db/index.ts";
import { seedDefaultData } from "./src/db/seed.ts";
import bcrypt from "bcryptjs";
import {
  users,
  vendors,
  products,
  orders,
  orderItems,
  riders,
  paymentGateways,
  addresses,
  userSavedAddresses,
  extremeLocationTiers,
  extremeLocations,
  employees,
  systemSettings,
  reviews,
  walletTransactions,
  appNotifications,
  pushSubscriptions,
  auditLogs,
  deliveryCodes,
  chatThreads,
  chatMessages,
  chatReads,
  payoutLogs,
} from "./src/db/schema.ts";
import { registerChatRoutes } from "./src/server/chat.ts";
import { registerRiderTelegram, setupRiderBotWebhook, postJobToRiders, closeJobPost } from "./src/server/riderTelegram.ts";
import { registerExtraRoutes, loadMapSettings, checkCoverage, googleTileConfig } from "./src/server/extras.ts";
import { quoteOrder, validCoord, loadPricingSettings, DEFAULT_DELIVERY_PRICING } from "./src/server/pricing.ts";
import { uploadPublicImage, uploadPrivateImage, getSignedPrivateUrl, isPublicR2Configured, isPrivateR2Configured } from "./src/server/r2.ts";
import { eq, sql, inArray, count, sum, and, or, ilike, gte, lte, desc, isNull, asc, gt } from "drizzle-orm";
import nodemailer from "nodemailer";
import jwt from "jsonwebtoken";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import webpush from "web-push";
import crypto from "crypto";

// Web Push setup
// Keys come ONLY from the environment now. The old hardcoded fallback pair
// sat in this public repo (so anyone could have signed pushes with it), and
// the app's copy of the public key was hardcoded separately -- if the two
// ever differed, every push silently failed. The app now fetches the public
// key from /api/push/public-key, so there is exactly one source of truth.
// Generate a pair once on the server with:  npx web-push generate-vapid-keys
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || "";
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY || "";
let pushEnabled = false;
if (vapidPublicKey && vapidPrivateKey) {
  try {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || "mailto:support@owodefood.com",
      vapidPublicKey,
      vapidPrivateKey
    );
    pushEnabled = true;
  } catch (e) {
    console.error("[PUSH] Invalid VAPID keys -- push notifications disabled:", e);
  }
} else {
  console.warn("[PUSH] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set -- push notifications disabled.");
}

// Sends a phone/desktop notification to every device a user has
// registered. Never throws -- a failed push must never break the request
// that triggered it. Dead subscriptions (uninstalled app, revoked
// permission) are cleaned up automatically.
async function sendPushToUsers(userIds: string[], data: { title: string; body: string; url?: string; tag?: string; urgent?: boolean }) {
  if (!pushEnabled) return;
  const ids = Array.from(new Set(userIds.filter(Boolean)));
  if (ids.length === 0) return;
  try {
    const subs = await db.select().from(pushSubscriptions).where(inArray(pushSubscriptions.userId, ids));
    const payload = JSON.stringify({ title: data.title, body: data.body, message: data.body, url: data.url || "/", tag: data.tag, urgent: !!data.urgent });
    await Promise.all(subs.map(async (sub: any) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload,
          { TTL: 60 * 60, urgency: data.urgent ? "high" : "normal" }
        );
      } catch (e: any) {
        if (e?.statusCode === 410 || e?.statusCode === 404 || e?.statusCode === 403) {
          // 403 = subscription was made with a different (e.g. the old
          // hardcoded) key -- useless now; the app will re-subscribe.
          await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, sub.id));
        }
      }
    }));
  } catch (e) {
    console.error("[PUSH] send failed:", e);
  }
}

// The user ID behind a rider record ("r-...") or vendor record.
async function riderUserId(riderId?: string | null): Promise<string | null> {
  if (!riderId) return null;
  const rows = await db.select({ userId: riders.userId }).from(riders).where(eq(riders.id, riderId)).limit(1);
  return rows[0]?.userId || null;
}
async function vendorUserId(vendorId?: string | null): Promise<string | null> {
  if (!vendorId) return null;
  const rows = await db.select({ userId: vendors.userId }).from(vendors).where(eq(vendors.id, vendorId)).limit(1);
  return rows[0]?.userId || null;
}

// FATAL if missing -- deliberately no fallback value. The previous
// hardcoded fallback ("secure_fallback_secret_xyz123") sat in this public
// repo, and the startup check meant to catch a missing JWT_SECRET
// (validateEnvironment) never actually runs on Vercel, since startServer()
// is explicitly skipped there -- so that fallback was one missing env var
// away from being live in production with zero warning. This throws
// immediately at module load, unconditionally, on every environment.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error("FATAL: JWT_SECRET environment variable is not set. Refusing to start with an insecure fallback secret.");
}

// Middleware to verify JWT token securely
const verifyTokenOptional = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const authHeader = req.headers.authorization;
  const xAuthHeader = req.headers["x-auth-token"] as string;
  let token = "";
  
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  } else if (xAuthHeader) {
    token = xAuthHeader;
  }

  if (token) {
    try {
      (req as any).user = jwt.verify(token, JWT_SECRET);
    } catch (e: any) {
      (req as any).jwtError = e.message;
    }
  }
  next();
};

import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import compression from "compression";

const app = express();
const PORT = process.env.PORT || 3000;

// Compresses every response before it goes over the wire (gzip/brotli,
// negotiated automatically per-client). Purely transport-level -- no
// data shape, field, or endpoint behavior changes at all, so nothing
// that already works can break from this. JSON responses in particular
// compress very well (repeated field names like "customerId" across
// many orders), and it's completely transparent to every consumer since
// fetch()/res.json() handle decompression automatically on both ends.
app.use(compression());

// Socket.io Server Setup
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: {
    origin: process.env.NODE_ENV === "production" ? false : "http://localhost:5173",
    methods: ["GET", "POST"]
  }
});

// SECURED LIVE-UPDATE ROOMS
// Previously any browser could emit "join" with ANY room name ("admin", a
// vendor's ID, another customer's ID) and the server joined it blindly --
// so anyone could silently receive every new order (names, phones,
// addresses) meant for admins. Now the socket must present the same JWT
// the REST API uses, and the server itself works out which rooms that
// user is actually entitled to, from the database. A "join" request for
// anything outside that set is ignored. A socket with no/invalid token
// still connects (so public config broadcasts keep working) but joins no
// private rooms at all.
const SUPER_ADMIN_EMAILS_SOCKET = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];

// Any employee account (not marked inactive in Manage Staff). Used for the
// support inbox, which every staff member may answer.
async function isActiveEmployee(u: any): Promise<boolean> {
  const roles: string[] = Array.isArray(u?.roles) ? u.roles : [];
  if (!(roles.includes("employee") || u?.role === "employee")) return false;
  if (!u.email) return true;
  const rows = await db.select({ status: employees.status }).from(employees).where(eq(employees.email, String(u.email).toLowerCase())).limit(1);
  return rows.length === 0 || rows[0].status !== "inactive";
}

async function getAllowedSocketRooms(tokenUser: any): Promise<Set<string>> {
  const rooms = new Set<string>();
  if (!tokenUser?.id) return rooms;

  const userRows = await db.select().from(users).where(eq(users.id, tokenUser.id)).limit(1);
  if (userRows.length === 0 || userRows[0].isSuspended) return rooms;
  const u: any = userRows[0];
  const roles: string[] = Array.isArray(u.roles) ? u.roles : [];

  rooms.add(u.id);

  const isAdminUser = roles.includes("admin") || roles.includes("super_admin") || u.role === "admin" || u.role === "super_admin" || SUPER_ADMIN_EMAILS_SOCKET.includes(u.email);
  if (isAdminUser) rooms.add("admin");
  // Support inbox: every admin AND every active employee.
  if (isAdminUser || await isActiveEmployee(u)) rooms.add("staff");

  const ownedVendors = await db.select({ id: vendors.id }).from(vendors).where(eq(vendors.userId, u.id));
  for (const v of ownedVendors) rooms.add(v.id);

  const ownedRiders = await db.select({ id: riders.id, status: riders.status }).from(riders).where(eq(riders.userId, u.id));
  for (const r of ownedRiders) {
    // Rider-ID room: lets order updates addressed to payload.riderId
    // (which is the "r-..." rider ID, not the user ID) actually arrive.
    rooms.add(r.id);
    if (r.status === "approved") rooms.add("riders");
  }
  return rooms;
}

io.on("connection", async (socket) => {
  let allowed = new Set<string>();
  try {
    const token = (socket.handshake.auth as any)?.token;
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET);
      allowed = await getAllowedSocketRooms(decoded);
    }
  } catch {
    allowed = new Set();
  }
  (socket.data as any).allowedRooms = allowed;
  for (const room of allowed) socket.join(room);

  // Kept for compatibility with older cached app versions that still ask
  // to join rooms by name -- only honoured if the room is in the set the
  // server already worked out for this user.
  socket.on("join", (room) => {
    if (typeof room === "string" && allowed.has(room)) socket.join(room);
  });
});


// Security Middlewares

// R2 images now live on real external URLs (the custom domain from
// R2_PUBLIC_BASE_URL, plus the raw *.r2.cloudflarestorage.com endpoint as
// a safety net for any records saved before the custom domain was set up)
// -- this reads the actual configured domain at startup, rather than
// hardcoding one specific deployment's domain, so it stays correct if the
// custom domain is ever changed.
// MAP TILES. Default is OpenStreetMap's own tile server, which is fine
// for testing and light use. For a live app, get a free key from a tile
// provider (e.g. MapTiler) and set MAP_TILE_URL in .env, for example:
//   MAP_TILE_URL=https://api.maptiler.com/maps/streets-v2/{z}/{x}/{y}.png?key=YOUR_KEY
//   MAP_TILE_ATTRIBUTION=© MapTiler © OpenStreetMap contributors
const MAP_TILE_URL = process.env.MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const MAP_TILE_ATTRIBUTION = process.env.MAP_TILE_ATTRIBUTION || "© OpenStreetMap contributors";
let mapTileOrigin: string | null = null;
try {
  mapTileOrigin = new URL(MAP_TILE_URL.replace(/\{[a-z]\}/g, "a").replace(/\{[a-z]\}/g, "0")).origin;
} catch {
  console.error("[CSP] MAP_TILE_URL isn't a valid URL -- maps will not load.");
}

let r2PublicOrigin: string | null = null;
try {
  if (process.env.R2_PUBLIC_BASE_URL) r2PublicOrigin = new URL(process.env.R2_PUBLIC_BASE_URL).origin;
} catch {
  console.error("[CSP] R2_PUBLIC_BASE_URL is set but isn't a valid URL -- skipping it in the image policy.");
}

app.use(helmet({
  // Only enforced in production -- Vite's dev server/HMR genuinely needs a
  // much looser policy (inline scripts, eval, its own websocket), which is
  // the original reason this was disabled outright. Real users only ever
  // hit the production build, so restricting it to production closes the
  // actual gap without touching local development at all.
  contentSecurityPolicy: process.env.NODE_ENV === "production" ? {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"], // single bundled module script only, nothing inline anywhere in index.html
      // 'unsafe-inline' is required here specifically because React writes
      // inline `style={{...}}` attributes directly onto DOM elements
      // (used throughout this app, e.g. heroBanner.backgroundColor) --
      // this is a standard, expected CSP allowance for React apps, not a
      // loophole; script-src above stays strict without it.
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      // 'data:' still allowed for any images not yet migrated off base64.
      // The R2 domains below cover real uploaded images post-migration --
      // deliberately still a specific, known list, not a broad https:
      // wildcard, matching the original intent of only opening this up to
      // exactly the domains actually in use.
      // 'blob:' is required specifically for SecureImage (private receipts
      // and pickup vouchers) -- it fetches the image bytes itself, then
      // displays them via a browser-generated blob: URL rather than a
      // real hosted link, since the image was never at a public URL to
      // begin with. This is a fixed browser-generated scheme, not a
      // domain, so it doesn't widen what's allowed the way adding a real
      // external domain would.
      imgSrc: ["'self'", "data:", "blob:", "https://*.r2.cloudflarestorage.com", ...(r2PublicOrigin ? [r2PublicOrigin] : []), ...(mapTileOrigin ? [mapTileOrigin] : []), "https://tile.googleapis.com"],
      connectSrc: ["'self'", "ws:", "wss:"], // ws/wss for the Socket.io connection
      objectSrc: ["'none'"],
      frameAncestors: ["'self'"],
    },
  } : false,
}));
app.use(cors({
  origin: process.env.NODE_ENV === "production" ? false : "http://localhost:5173"
}));

app.set("trust proxy", 1);

// Rate limiting for auth endpoints (100 requests per 15 minutes)
const authLimiter = process.env.VERCEL ? (req: express.Request, res: express.Response, next: express.NextFunction) => next() : rateLimit({
  windowMs: 15 * 60 * 1000, 
  max: 100,
  message: { error: "Too many requests from this IP, please try again after 15 minutes." },
  standardHeaders: true, 
  legacyHeaders: false,
});

// Body size limit is chosen per-route rather than one blanket number for
// the whole app. Only two routes legitimately carry base64-encoded image
// data today (product/vendor photos, payment receipts) -- everything else
// is small text/JSON fields, so a global 50mb limit meant every endpoint,
// including login and PIN verification, accepted request bodies far
// larger than they'd ever legitimately need, which is unnecessary
// resource-exhaustion exposure. This narrows that to just the two routes
// that actually need it; once the R2 migration moves images to real
// hosted links instead of embedded base64, these two can shrink right
// down alongside everything else, with no structural change needed here.
const jsonLargeLimit = express.json({ limit: "50mb" });
const jsonDefaultLimit = express.json({ limit: "2mb" });
app.use((req, res, next) => {
  if (req.path === "/api/sync/save" || req.path === "/api/checkout") {
    return jsonLargeLimit(req, res, next);
  }
  return jsonDefaultLimit(req, res, next);
});

// -------------------------------------------------------------
// SECURE LAZY SMTP EMAIL SENDER (ZEPTOMAIL SUPPORTED)
// -------------------------------------------------------------
let transporter: any = null;

function getMailTransporter() {
  if (!transporter) {
    const host = process.env.SMTP_HOST || "smtp.zeptomail.com";
    const port = Number(process.env.SMTP_PORT) || 587;
    // Secure is true for 465, false for 587 or other ports
    const secure = process.env.SMTP_SECURE === "true" || port === 465;
    const user = process.env.SMTP_USER || "emailapikey";
    const pass = process.env.SMTP_PASS;

    if (!pass) {
      console.warn("SMTP_PASS is not configured. Email notifications will operate in STDOUT simulation mode.");
      return null;
    }

    transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass,
      },
      // Fail fast instead of hanging past the serverless function's execution
      // limit (which surfaces as a platform-level timeout/non-JSON response
      // on Vercel, rather than a clean JSON error from our own try/catch).
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 8000,
    });
  }
  return transporter;
}

// -------------------------------------------------------------
// TELEGRAM ORDER ALERTS
// -------------------------------------------------------------
// Fires into a staff group and/or a personal DM whenever a new order is
// placed. Deliberately "fire and forget" from the caller's perspective —
// a Telegram outage should never block or delay real order placement, so
// every failure here is caught and logged, never thrown.
async function sendTelegramNotification(text: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log(`[TELEGRAM SIMULATION] ${text}`);
    return;
  }

  const chatIds = [process.env.TELEGRAM_GROUP_CHAT_ID, process.env.TELEGRAM_DM_CHAT_ID].filter(Boolean) as string[];
  if (chatIds.length === 0) {
    console.log(`[TELEGRAM SIMULATION - no chat IDs configured] ${text}`);
    return;
  }

  for (const chatId of chatIds) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
      });
      if (!response.ok) {
        const errorBody = await response.text();
        console.error(`Telegram notification failed for chat ${chatId}:`, errorBody);
      }
    } catch (e) {
      console.error(`Telegram notification failed for chat ${chatId}:`, e);
    }
  }
}

// Sends a payment receipt image with an order-details caption -- used for
// bank-transfer orders specifically. Handles both of the two shapes a
// receipt can currently/eventually take, with no code change needed when
// the storage format changes from one to the other:
//   - a base64 data URI (today's format -- images stored directly in the DB)
//   - a real hosted URL (the format after the planned R2 migration)
// Falls back to a text-only alert (via sendTelegramNotification) if the
// image can't be sent for any reason, so a bad/oversized/malformed receipt
// never means the order goes completely unnoticed in Telegram.
async function sendTelegramPhoto(caption: string, imageData: string) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log(`[TELEGRAM SIMULATION - photo] ${caption}`);
    return;
  }

  const chatIds = [process.env.TELEGRAM_GROUP_CHAT_ID, process.env.TELEGRAM_DM_CHAT_ID].filter(Boolean) as string[];
  if (chatIds.length === 0) {
    console.log(`[TELEGRAM SIMULATION - photo, no chat IDs configured] ${caption}`);
    return;
  }

  const isDataUri = imageData.startsWith("data:");
  let photoBlob: Blob | null = null;

  if (isDataUri) {
    const match = imageData.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) {
      console.error("Telegram receipt photo skipped: unrecognized data URI format.");
      await sendTelegramNotification(`${caption}\n\n⚠️ Receipt image could not be attached (unrecognized format).`);
      return;
    }
    const [, mimeType, base64Data] = match;
    const buffer = Buffer.from(base64Data, "base64");
    // Telegram's own hard limit for sendPhoto is 10MB -- the app's own
    // compression already keeps receipts well under this in practice, but
    // this guards against ever silently failing on an oversized one.
    if (buffer.length > 10 * 1024 * 1024) {
      console.error("Telegram receipt photo skipped: image exceeds 10MB.");
      await sendTelegramNotification(`${caption}\n\n⚠️ Receipt image was too large to attach — please check the admin panel.`);
      return;
    }
    photoBlob = new Blob([buffer], { type: mimeType });
  }

  for (const chatId of chatIds) {
    try {
      let response: Response;
      if (isDataUri && photoBlob) {
        const formData = new FormData();
        formData.append("chat_id", chatId);
        formData.append("caption", caption);
        formData.append("parse_mode", "HTML");
        formData.append("photo", photoBlob, "receipt.jpg");
        response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: "POST",
          body: formData,
        });
      } else {
        response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, photo: imageData, caption, parse_mode: "HTML" }),
        });
      }
      if (!response.ok) {
        const errorBody = await response.text();
        console.error(`Telegram photo send failed for chat ${chatId}:`, errorBody);
      }
    } catch (e) {
      console.error(`Telegram photo send failed for chat ${chatId}:`, e);
    }
  }
}

async function sendEmailNotification(to: string, subject: string, htmlContent: string) {
  try {
    const mailer = getMailTransporter();
    const fromName = process.env.SMTP_FROM_NAME || "Owode Food";
    const fromEmail = process.env.SMTP_FROM_EMAIL || "noreply@owodefood.com";

    if (!mailer) {
      console.log(`[SMTP SIMULATION] TO: ${to}\nSUBJECT: ${subject}\nHTML:\n${htmlContent}\n====================`);
      return { success: true, simulated: true };
    }

    const info = await mailer.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to,
      subject,
      html: htmlContent,
    });

    console.log(`[SMTP SUCCESS] Message sent successfully to ${to}. ID: ${info.messageId}`);
    return { success: true, messageId: info.messageId };
  } catch (err: any) {
    console.error("[SMTP ERROR] Failed to deliver secure email:", err.message || err);
    return { success: false, error: err.message || String(err) };
  }
}

// Every email template previously used a plain emoji for its header,
// even though an actual uploaded brand logo has been available since
// earlier this session -- it just was never plumbed through to the
// backend's email-sending code, only used on the frontend. This fetches
// whatever logo has been uploaded and returns ready-to-use header HTML;
// falls back to the given emoji if no logo has been set, so every email
// still looks reasonable with zero configuration.
async function getEmailHeaderHtml(fallbackEmoji: string): Promise<string> {
  try {
    const logoRow = await db.select().from(systemSettings).where(eq(systemSettings.key, "brandLogo")).limit(1);
    const logoDataUrl = logoRow[0]?.value;
    if (logoDataUrl) {
      return `<img src="${logoDataUrl}" alt="Owode Food" style="max-width: 120px; max-height: 60px; object-fit: contain;" />`;
    }
  } catch (err) {
    console.error("[getEmailHeaderHtml] Failed to fetch brand logo, using fallback:", err);
  }
  return `<span style="font-size: 32px;">${fallbackEmoji}</span>`;
}

const APP_VERSION = process.env.APP_VERSION || Date.now().toString();

// App Version Endpoint
app.get("/api/version", (req, res) => {
  res.json({ version: APP_VERSION });
});

app.get("/api/env-check", (req, res) => {
  res.json({ 
    hasDbUrl: !!process.env.DATABASE_URL, 
    hasSqlHost: !!process.env.SQL_HOST,
    dbStart: process.env.DATABASE_URL ? process.env.DATABASE_URL.substring(0, 15) : "none",
    vercel: process.env.VERCEL,
    hasSmtpPass: !!process.env.SMTP_PASS,
    smtpHost: process.env.SMTP_HOST || "smtp.zeptomail.com (default)",
    smtpPort: process.env.SMTP_PORT || "587 (default)",
    smtpUser: process.env.SMTP_USER ? "set" : "using default 'emailapikey'"
  });
});

// SMTP Secure Pin Delivery Endpoint
app.post("/api/email/send-pin", authLimiter, async (req, res) => {
  const { toEmail, name, pin } = req.body;
  if (!toEmail || !pin) {
    return res.status(400).json({ error: "Missing recipient email address ('toEmail') or PIN code ('pin')" });
  }

  const headerHtml = await getEmailHeaderHtml("🔐");
  const result = await sendEmailNotification(
    toEmail,
    `Owode Food - Your Secure Login Verification Code`,
    `
    <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
      <div style="text-align: center; margin-bottom: 24px;">
        ${headerHtml}
        <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; text-transform: uppercase;">Owode Food</h2>
        <span style="font-size: 10px; color: #3b82f6; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">Secure Account Verification</span>
      </div>
      <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello ${name || "User"},</p>
      <p style="font-size: 14px; color: #374151; line-height: 1.6;">To complete your sign in on <strong>Owode Food</strong>, please use the following secure 4-digit verification PIN:</p>
      
      <div style="text-align: center; margin: 30px 0;">
        <span style="display: inline-block; background-color: #f1f5f9; color: #070329; font-size: 32px; font-weight: 800; padding: 12px 30px; border-radius: 12px; letter-spacing: 8px; font-family: monospace; border: 1px solid #e2e8f0;">${pin}</span>
      </div>

      <p style="font-size: 12px; color: #64748b; line-height: 1.6; text-align: center;">This PIN is valid for 10 minutes. Please do not share this code with anyone.</p>
      
      <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 24px 0;" />
      <div style="text-align: center;">
        <p style="font-size: 11px; color: #94a3b8; margin: 0;">Sent via Owode Food Secure Services</p>
        <p style="font-size: 10px; color: #cbd5e1; margin: 4px 0 0 0;">If you did not request this, please ignore this email.</p>
      </div>
    </div>
    `
  );

  if (!result.success) {
    // SECURE BACKEND LOGGING: Only the server admin can see this in cPanel logs. The frontend never receives it.
    console.error(`[SECURE LOG] Email delivery failed for ${toEmail}. The generated PIN was: ${pin}`);
  } else {
    console.log(`[SECURE LOG] PIN successfully sent to ${toEmail}`);
  }

  res.json(result);
});

// Forgotten PIN reset -- step 1: request a code.
// Previously this whole flow generated and checked its verification code
// entirely in the browser, which meant the "proof it's really you" step
// could be bypassed trivially with dev tools, and separately, the actual
// PIN change was blocked by the normal auth checks anyway (an
// unauthenticated person can't update an existing user's data) -- so the
// flow could not have completed successfully at all as it stood. This
// generates and stores the code server-side, with an expiry, and the
// confirm step below is the only thing authorized to change the PIN
// after checking it. Reuses the existing generic systemSettings
// key-value table for storage -- no schema change needed.
app.post("/api/auth/request-pin-reset", authLimiter, async (req, res) => {
  try {
    const { identifier } = req.body;
    if (!identifier) {
      return res.status(400).json({ error: "Missing identifier" });
    }

    const cleanIdentifier = String(identifier).trim().toLowerCase();
    const phoneIdentifier = cleanIdentifier.replace(/[\s\-\+\(\)]/g, "");

    const userResult = await db.select().from(users).where(
      sql`lower(${users.email}) = ${cleanIdentifier} OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${users.phone}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') = ${phoneIdentifier}`
    ).limit(1);

    // Deliberately the same success response whether or not an account
    // exists -- otherwise this endpoint becomes a way to check which
    // emails/phones have accounts on the platform just by watching the
    // response, which is its own real privacy leak.
    if (userResult.length === 0) {
      return res.json({ success: true });
    }

    const user = userResult[0];
    const code = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000; // 10 minutes, matching the existing email copy

    await db.insert(systemSettings).values({
      key: `pin_reset_${user.id}`,
      value: JSON.stringify({ code, expiresAt }),
    }).onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: JSON.stringify({ code, expiresAt }) },
    });

    const headerHtml = await getEmailHeaderHtml("🔑");
    const result = await sendEmailNotification(
      user.email,
      `Owode Food - Your PIN Reset Code`,
      `
      <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
        <div style="text-align: center; margin-bottom: 24px;">
          ${headerHtml}
          <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; text-transform: uppercase;">Owode Food</h2>
          <span style="font-size: 10px; color: #3b82f6; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">PIN Reset Request</span>
        </div>
        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello ${user.name || "User"},</p>
        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Use the following code to reset your security PIN:</p>
        <div style="text-align: center; margin: 30px 0;">
          <span style="display: inline-block; background-color: #f1f5f9; color: #070329; font-size: 32px; font-weight: 800; padding: 12px 30px; border-radius: 12px; letter-spacing: 8px; font-family: monospace; border: 1px solid #e2e8f0;">${code}</span>
        </div>
        <p style="font-size: 12px; color: #64748b; line-height: 1.6; text-align: center;">This code is valid for 10 minutes. If you did not request this, please ignore this email -- your PIN will not change unless this code is entered.</p>
      </div>
      `
    );

    if (!result.success) {
      console.error(`[SECURE LOG] PIN reset email delivery failed for ${user.email}`);
    }

    res.json({ success: true });
  } catch (error: any) {
    console.error("PIN reset request failed:", error);
    res.status(500).json({ error: "Failed to process the reset request. Please try again." });
  }
});

// Forgotten PIN reset -- step 2: verify the code and actually change the
// PIN. This is the only thing that changes the PIN in this flow -- it
// intentionally does not go through the normal USER_UPSERT path (which
// requires being logged in as that user or an admin), since proving
// knowledge of the emailed code IS the authorization here.
app.post("/api/auth/confirm-pin-reset", authLimiter, async (req, res) => {
  try {
    const { identifier, code, newPin } = req.body;
    if (!identifier || !code || !newPin) {
      return res.status(400).json({ error: "Missing identifier, code, or new PIN." });
    }

    const cleanIdentifier = String(identifier).trim().toLowerCase();
    const phoneIdentifier = cleanIdentifier.replace(/[\s\-\+\(\)]/g, "");

    const userResult = await db.select().from(users).where(
      sql`lower(${users.email}) = ${cleanIdentifier} OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${users.phone}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') = ${phoneIdentifier}`
    ).limit(1);

    if (userResult.length === 0) {
      return res.status(400).json({ error: "Invalid or expired reset code." });
    }
    const user = userResult[0];

    // Brute-force lock: 5 wrong-code guesses locks this user's reset flow
    // for 10 minutes -- matching the code's own expiry window, since a
    // locked-out code needed a fresh request anyway. Without this, a
    // 4-digit code (9,000 possibilities) is guessable in that same window.
    const lockCheck = await checkBruteForceLock(`pinreset_${user.id}`, 5, 10 * 60 * 1000);
    if (lockCheck.locked) {
      return res.status(429).json({ error: `Too many incorrect attempts. Please request a new code in ${lockCheck.retryAfterMinutes} minute(s).` });
    }

    const storedRows = await db.select().from(systemSettings).where(eq(systemSettings.key, `pin_reset_${user.id}`)).limit(1);
    if (storedRows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired reset code. Please request a new one." });
    }

    let stored: { code: string; expiresAt: number };
    try {
      stored = JSON.parse(storedRows[0].value);
    } catch {
      return res.status(400).json({ error: "Invalid or expired reset code. Please request a new one." });
    }

    if (Date.now() > stored.expiresAt) {
      await db.delete(systemSettings).where(eq(systemSettings.key, `pin_reset_${user.id}`));
      return res.status(400).json({ error: "This reset code has expired. Please request a new one." });
    }

    if (String(code).trim() !== stored.code) {
      await recordFailedAttempt(`pinreset_${user.id}`, 10 * 60 * 1000);
      return res.status(400).json({ error: "Incorrect verification code. Please check and try again." });
    }

    // Correct code proven -- clear the lock so a legitimate follow-up
    // reset later isn't penalized by earlier genuine typos.
    await clearBruteForceLock(`pinreset_${user.id}`);

    const hashedPin = await bcrypt.hash(String(newPin), 10);
    await db.update(users).set({ pin: hashedPin }).where(eq(users.id, user.id));

    // One-time use -- the code can't be replayed for a second reset.
    await db.delete(systemSettings).where(eq(systemSettings.key, `pin_reset_${user.id}`));

    const token = jwt.sign(
      { id: user.id, role: user.role, roles: user.roles, email: user.email },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({ success: true, token, user: { ...user, pin: undefined } });
  } catch (error: any) {
    console.error("PIN reset confirmation failed:", error);
    res.status(500).json({ error: "Failed to reset the PIN. Please try again." });
  }
});

// New-device verification, shown after a correct email+PIN login when the
// device hasn't been seen before (or it's been 30+ days). The screen has
// always said "a code has been sent to your email" -- until now, that was
// never actually true: the code was generated purely in the browser and
// compared to itself, with no real delivery at all, meaning nobody could
// legitimately complete this step. Mirrors the existing PIN-reset
// endpoints' pattern exactly (server-generated code, stored with an
// expiry, real email, brute-force protected).
app.post("/api/auth/request-device-verification", authLimiter, async (req, res) => {
  try {
    const { userId } = req.body;
    if (!userId) {
      return res.status(400).json({ error: "Missing userId." });
    }
    const userResult = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (userResult.length === 0) {
      return res.status(400).json({ error: "Account not found." });
    }
    const user = userResult[0];
    const code = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = Date.now() + 10 * 60 * 1000;

    await db.insert(systemSettings).values({
      key: `device_verify_${user.id}`,
      value: JSON.stringify({ code, expiresAt }),
    }).onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: JSON.stringify({ code, expiresAt }) },
    });

    const headerHtml = await getEmailHeaderHtml("🔒");
    const result = await sendEmailNotification(
      user.email,
      `Owode Food - New Device Verification Code`,
      `
      <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
        <div style="text-align: center; margin-bottom: 24px;">
          ${headerHtml}
          <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px; text-transform: uppercase;">Owode Food</h2>
          <span style="font-size: 10px; color: #3b82f6; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">New Device Sign-In</span>
        </div>
        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello ${user.name || "there"},</p>
        <p style="font-size: 14px; color: #374151; line-height: 1.6;">We noticed a sign-in from a device we don't recognize. Enter this code to confirm it's really you:</p>
        <div style="text-align: center; margin: 30px 0;">
          <span style="display: inline-block; background-color: #f1f5f9; color: #070329; font-size: 32px; font-weight: 800; padding: 12px 30px; border-radius: 12px; letter-spacing: 8px; font-family: monospace; border: 1px solid #e2e8f0;">${code}</span>
        </div>
        <p style="font-size: 12px; color: #64748b; line-height: 1.6; text-align: center;">This code is valid for 10 minutes. If this wasn't you, please change your PIN immediately.</p>
      </div>
      `
    );

    if (!result.success) {
      console.error(`[SECURE LOG] Device verification email delivery failed for ${user.email}`);
    }

    res.json({ success: true });
  } catch (error: any) {
    console.error("Device verification request failed:", error);
    res.status(500).json({ error: "Failed to send verification code. Please try again." });
  }
});

app.post("/api/auth/confirm-device-verification", authLimiter, async (req, res) => {
  try {
    const { userId, code } = req.body;
    if (!userId || !code) {
      return res.status(400).json({ error: "Missing userId or code." });
    }

    // Same 5-attempt, 10-minute lock as PIN reset -- a 4-digit code is
    // guessable in ~9,000 tries otherwise.
    const lockCheck = await checkBruteForceLock(`deviceverify_${userId}`, 5, 10 * 60 * 1000);
    if (lockCheck.locked) {
      return res.status(429).json({ error: `Too many incorrect attempts. Please request a new code in ${lockCheck.retryAfterMinutes} minute(s).` });
    }

    const storedRows = await db.select().from(systemSettings).where(eq(systemSettings.key, `device_verify_${userId}`)).limit(1);
    if (storedRows.length === 0) {
      return res.status(400).json({ error: "Invalid or expired code. Please request a new one." });
    }

    let stored: { code: string; expiresAt: number };
    try {
      stored = JSON.parse(storedRows[0].value);
    } catch {
      return res.status(400).json({ error: "Invalid or expired code. Please request a new one." });
    }

    if (Date.now() > stored.expiresAt) {
      await db.delete(systemSettings).where(eq(systemSettings.key, `device_verify_${userId}`));
      return res.status(400).json({ error: "This code has expired. Please request a new one." });
    }

    if (String(code).trim() !== stored.code) {
      await recordFailedAttempt(`deviceverify_${userId}`, 10 * 60 * 1000);
      return res.status(400).json({ error: "Incorrect verification code. Please check and try again." });
    }

    await clearBruteForceLock(`deviceverify_${userId}`);
    // One-time use.
    await db.delete(systemSettings).where(eq(systemSettings.key, `device_verify_${userId}`));

    res.json({ success: true });
  } catch (error: any) {
    console.error("Device verification confirmation failed:", error);
    res.status(500).json({ error: "Failed to verify the code. Please try again." });
  }
});

// Secure User Existence Check
app.post("/api/auth/check-user", async (req, res) => {
  try {
    const { identifier } = req.body;
    if (!identifier) {
      return res.status(400).json({ error: "Missing identifier" });
    }

    const cleanIdentifier = identifier.trim().toLowerCase();
    const phoneIdentifier = cleanIdentifier.replace(/[\s\-\+\(\)]/g, "");

    const userResult = await db.select().from(users).where(
      sql`lower(${users.email}) = ${cleanIdentifier} OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${users.phone}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') = ${phoneIdentifier}`
    ).limit(1);

    if (userResult.length === 0) {
      return res.json({ exists: false });
    }

    const user = userResult[0];
    return res.json({
      exists: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        role: user.role,
        roles: user.roles
      }
    });
  } catch (err) {
    console.error("Check user error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Backend JWT Authentication Login
// -------------------------------------------------------------
// DATABASE-BACKED BRUTE-FORCE PROTECTION
// -------------------------------------------------------------
// express-rate-limit's in-memory store doesn't work reliably on Vercel --
// serverless functions don't share memory between invocations, so an
// in-memory counter can silently reset on every request. This persists
// attempt counts in the existing systemSettings table instead (same
// key-value pattern already used everywhere else in this project), so a
// lock genuinely holds regardless of which serverless instance handles
// the next request.
async function checkBruteForceLock(key: string, maxAttempts: number, windowMs: number): Promise<{ locked: boolean; retryAfterMinutes?: number }> {
  const settingKey = `bf_${key}`;
  const rows = await db.select().from(systemSettings).where(eq(systemSettings.key, settingKey)).limit(1);
  if (rows.length === 0) return { locked: false };

  let data: { count: number; windowStart: number };
  try {
    data = JSON.parse(rows[0].value);
  } catch {
    return { locked: false };
  }

  const now = Date.now();
  if (now - data.windowStart > windowMs) return { locked: false }; // window expired, treat as fresh

  if (data.count >= maxAttempts) {
    const retryAfterMinutes = Math.max(1, Math.ceil((windowMs - (now - data.windowStart)) / 60000));
    return { locked: true, retryAfterMinutes };
  }

  return { locked: false };
}

async function recordFailedAttempt(key: string, windowMs: number): Promise<void> {
  const settingKey = `bf_${key}`;
  const rows = await db.select().from(systemSettings).where(eq(systemSettings.key, settingKey)).limit(1);
  const now = Date.now();

  let data: { count: number; windowStart: number };
  if (rows.length > 0) {
    try {
      const existing = JSON.parse(rows[0].value);
      data = (now - existing.windowStart > windowMs) ? { count: 1, windowStart: now } : { count: existing.count + 1, windowStart: existing.windowStart };
    } catch {
      data = { count: 1, windowStart: now };
    }
  } else {
    data = { count: 1, windowStart: now };
  }

  await db.insert(systemSettings).values({ key: settingKey, value: JSON.stringify(data) })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value: JSON.stringify(data) } });
}

async function clearBruteForceLock(key: string): Promise<void> {
  await db.delete(systemSettings).where(eq(systemSettings.key, `bf_${key}`));
}

// -------------------------------------------------------------
// GRANULAR EMPLOYEE PERMISSIONS
// -------------------------------------------------------------
// Full admin/super_admin always bypasses this entirely (unrestricted, as
// before). An "employee" role session only gets through if their
// employees-table record actually lists the specific permission --
// previously, "isAdmin" checks throughout this file either excluded
// "employee" entirely (silently blocking every employee from actions
// they were assigned permission for in the UI) or included it as a
// blanket yes/no with no regard for which specific permission was
// actually granted. This looks the employee up by email (the only link
// the employees table has back to a real login) and checks their actual
// permissions array.
async function hasPermission(reqUser: any, permissionKey: string): Promise<boolean> {
  if (!reqUser) return false;
  const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
  const isFullAdmin = reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email);
  if (isFullAdmin) return true;

  const isEmployeeRole = reqUser.roles?.includes("employee") || reqUser.role === "employee";
  if (!isEmployeeRole || !reqUser.email) return false;

  const empRows = await db.select().from(employees).where(eq(employees.email, String(reqUser.email).toLowerCase())).limit(1);
  if (empRows.length === 0) return false;
  if (empRows[0].status !== "active") return false;

  return Array.isArray(empRows[0].permissions) && (empRows[0].permissions as string[]).includes(permissionKey);
}

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, pin } = req.body; // 'email' field here actually receives the 'identifier'
    const cleanIdentifier = email.trim().toLowerCase();
    const phoneIdentifier = cleanIdentifier.replace(/[\s\-\+\(\)]/g, "");

    // Brute-force lock: 5 failed attempts locks this identifier out for 15
    // minutes. Checked before the user lookup even happens, so a locked-out
    // identifier can't be used to keep probing at all -- and every failure
    // path below records identically, whether the identifier didn't match
    // any account or the PIN itself was wrong, so which failure reason
    // trips the lock never leaks whether an account exists.
    const lockCheck = await checkBruteForceLock(`login_${cleanIdentifier}`, 5, 15 * 60 * 1000);
    if (lockCheck.locked) {
      return res.status(429).json({ error: `Too many failed attempts. Please try again in ${lockCheck.retryAfterMinutes} minute(s).` });
    }

    const userResult = await db.select().from(users).where(
      sql`lower(${users.email}) = ${cleanIdentifier} OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${users.phone}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') = ${phoneIdentifier}`
    ).limit(1);

    if (userResult.length === 0) {
      await recordFailedAttempt(`login_${cleanIdentifier}`, 15 * 60 * 1000);
      return res.status(401).json({ error: "Invalid email or PIN" });
    }

    const user = userResult[0];

    // Check PIN with bcrypt or plaintext migration
    let pinValid = false;
    if (user.pin && (user.pin.startsWith("$2a$") || user.pin.startsWith("$2b$"))) {
      pinValid = await bcrypt.compare(pin, user.pin);
    } else {
      // Plaintext migration
      if (user.pin && user.pin === pin) {
        pinValid = true;
        // Hash and save immediately
        const hashedPin = await bcrypt.hash(pin, 10);
        await db.update(users).set({ pin: hashedPin }).where(eq(users.id, user.id));
      }
    }

    if (!pinValid) {
      await recordFailedAttempt(`login_${cleanIdentifier}`, 15 * 60 * 1000);
      return res.status(401).json({ error: "Invalid email or PIN" });
    }

    // Correct PIN proven -- this identifier is no longer a brute-force risk.
    await clearBruteForceLock(`login_${cleanIdentifier}`);

    if (user.isSuspended) {
      return res.status(403).json({ error: user.suspendedReason ? `Your account has been suspended: ${user.suspendedReason}` : "Your account has been suspended. Please contact support." });
    }

    const token = jwt.sign(
      { id: user.id, role: user.role, roles: user.roles, email: user.email },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({ success: true, token, user });
  } catch (error: any) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Login process failed: " + (error.message || String(error)) });
  }
});

// 1a-bis. Silent token refresh. JWTs are signed for 7 days, but nothing
// else in the app proactively renews one before it expires -- so a
// customer who's had the app open for a while (very common right at
// checkout, after sitting on a payment step) can have a perfectly valid
// *account* but an expired token, with no clean way to get a fresh one
// short of a full re-login. This re-issues a new token for anyone who can
// present a token that WE signed, even if it's expired, as long as it
// isn't impossibly old and the account is still real and not suspended --
// so a long-dead, leaked token can't be used to mint sessions forever, but
// an ordinary expired one can be silently renewed without interrupting
// whatever the person was doing (e.g. submitting payment proof).
app.post("/api/auth/refresh-token", async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) {
      return res.status(400).json({ error: "No token provided" });
    }

    let decoded: any;
    try {
      // ignoreExpiration: this is deliberately allowed to decode an
      // expired token -- the signature check below is what actually
      // proves it's genuinely one we issued, expiry is just a freshness
      // hint, not the security boundary here.
      decoded = jwt.verify(token, JWT_SECRET, { ignoreExpiration: true });
    } catch (e) {
      return res.status(401).json({ error: "Invalid token" });
    }

    const maxRefreshWindowMs = 30 * 24 * 60 * 60 * 1000; // 30 days past its own expiry
    if (decoded.exp && (Date.now() - decoded.exp * 1000) > maxRefreshWindowMs) {
      return res.status(401).json({ error: "Session too old to refresh. Please log in again." });
    }

    const userResult = await db.select().from(users).where(eq(users.id, decoded.id)).limit(1);
    if (userResult.length === 0) {
      return res.status(401).json({ error: "Account not found" });
    }
    const user = userResult[0];

    if (user.isSuspended) {
      return res.status(403).json({ error: user.suspendedReason ? `Your account has been suspended: ${user.suspendedReason}` : "Your account has been suspended. Please contact support." });
    }

    const newToken = jwt.sign(
      { id: user.id, role: user.role, roles: user.roles, email: user.email },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({ success: true, token: newToken, user });
  } catch (error: any) {
    console.error("Token refresh error:", error);
    res.status(500).json({ error: "Token refresh failed: " + (error.message || String(error)) });
  }
});

// 1b. Registration Endpoint: server-authoritative. The frontend must treat this
// response as the single source of truth — no local "success" before this
// call actually confirms it, and no silent local-only fallback if it fails.
app.post("/api/auth/register", async (req, res) => {
  try {
    const { name, email, phone, role, gender, pin, businessName, cuisine, vehicleType } = req.body;

    if (!name || !email || !phone || !pin || !role) {
      return res.status(400).json({ error: "Missing required fields." });
    }
    if (String(pin).length < 4) {
      return res.status(400).json({ error: "PIN must be at least 4 digits." });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const cleanPhoneDigits = String(phone).replace(/[\s\-\+\(\)]/g, "");

    // Pre-check for a friendly error message. The unique index on email is the
    // real guarantee against race conditions (e.g. two devices registering the
    // same email at the same instant) — this check just gives a nicer message
    // in the common case.
    const existing = await db.select().from(users).where(
      sql`lower(${users.email}) = ${cleanEmail} OR REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(${users.phone}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', '') = ${cleanPhoneDigits}`
    ).limit(1);

    if (existing.length > 0) {
      return res.status(409).json({ error: "An account with this email or phone number already exists." });
    }

    const newUserId = "u-" + Math.random().toString(36).substring(2, 11) + Date.now().toString(36);
    const finalRole = role === "customer" ? "customer" : role;
    const finalRoles = role === "customer" ? ["customer"] : ["customer", role];
    const hashedPin = await bcrypt.hash(String(pin), 10);
    const createdAt = new Date().toISOString();

    let newVendorRow: any = null;
    let newRiderRow: any = null;

    try {
      await db.transaction(async (tx) => {
        await tx.insert(users).values({
          id: newUserId,
          email: cleanEmail,
          name,
          phone,
          role: finalRole,
          roles: finalRoles,
          gender: gender || null,
          createdAt,
          pin: hashedPin,
        });

        if (role === "vendor") {
          newVendorRow = {
            id: "v-" + Math.random().toString(36).substring(2, 11),
            userId: newUserId,
            name: businessName || `${name}'s Eatery`,
            description: `Freshly prepared ${cuisine || "delicious"} food.`,
            cuisine: cuisine || "Continental",
            image: "/images/burger.png",
            rating: 5.0,
            address: "Food Street Market, District 1",
            status: "pending",
            createdAt,
          };
          await tx.insert(vendors).values(newVendorRow);
        } else if (role === "rider") {
          newRiderRow = {
            id: "r-" + Math.random().toString(36).substring(2, 11),
            userId: newUserId,
            name,
            phone,
            vehicleType: vehicleType || "motorcycle",
            status: "pending",
            isAvailable: true,
            createdAt,
          };
          await tx.insert(riders).values(newRiderRow);
        }
      });
    } catch (dbErr: any) {
      // Postgres unique_violation — the exact race condition this endpoint exists to prevent.
      if (dbErr.code === "23505") {
        return res.status(409).json({ error: "An account with this email or phone number already exists." });
      }
      throw dbErr;
    }

    const newUserRow = {
      id: newUserId,
      email: cleanEmail,
      name,
      phone,
      role: finalRole,
      roles: finalRoles,
      gender: gender || null,
      createdAt,
    };

    const token = jwt.sign(
      { id: newUserId, role: finalRole, roles: finalRoles, email: cleanEmail },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    res.json({ success: true, token, user: newUserRow, vendor: newVendorRow, rider: newRiderRow });

    // Welcome email is a nice-to-have, sent after responding — its failure
    // must never affect whether registration itself succeeded.
    sendEmailNotification(
      cleanEmail,
      `Welcome to Owode Food, ${name}!`,
      `<p>Hello ${name},</p><p>Your Owode Food account has been created successfully.</p>`
    ).catch((e) => console.error("[register] Welcome email failed (non-fatal):", e));

  } catch (error: any) {
    console.error("Register error:", error);
    res.status(500).json({ error: "Registration failed: " + (error.message || String(error)) });
  }
});

// 2a. Lightweight version check: tells the client whether anything has
// actually changed since it last loaded, so it doesn't need to re-download
// the entire dataset on every 15-second poll. This is a tiny response
// (a single timestamp string) versus the full /api/sync/load payload.
// Lightweight admin dashboard stats: computes aggregates directly in the
// database (COUNT/SUM) instead of requiring the client to download every
// order, user, vendor, and rider just to display a handful of numbers.
// Admin-only, since these are platform-wide figures.
// Server-side order search + filtering + pagination for Master Orders.
// Admin-only. Combines free-text search (order ID, customer name/phone,
// vendor, rider -- there's no dedicated "payment reference" field on
// orders, so a reference search matches against the order ID, the
// closest real equivalent) with Status, Order Type, Payment Status, and
// Date filters, all applied together server-side, with real pagination
// rather than the client sorting through everything already loaded.
app.get("/api/admin/orders-search", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const {
      search = "",
      status = "",
      orderType = "",
      paymentStatus = "",
      dateFrom = "",
      dateTo = "",
      batchDate = "",
      batchTime = "",
      page = "1",
      pageSize = "25",
    } = req.query;

    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const pageSizeNum = Math.min(100, Math.max(1, parseInt(pageSize as string, 10) || 25));

    const conditions: any[] = [];

    const searchTerm = String(search).trim();
    if (searchTerm) {
      const like = `%${searchTerm}%`;
      conditions.push(or(
        ilike(orders.id, like),
        ilike(orders.customerName, like),
        ilike(orders.customerPhone, like),
        ilike(orders.vendorName, like),
        ilike(orders.riderName, like)
      ));
    }

    if (status) {
      conditions.push(eq(orders.status, String(status)));
    }

    if (orderType === "batch") {
      conditions.push(sql`${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL`);
    } else if (orderType === "receipt_pickup") {
      conditions.push(eq(orders.orderType, "receipt_pickup"));
    } else if (orderType === "standard") {
      conditions.push(sql`${orders.orderType} != 'receipt_pickup' AND (${orders.batchDate} IS NULL OR ${orders.batchTime} IS NULL)`);
    }

    // "Payment Status" is derived from existing fields -- there's no
    // single dedicated column for it, since verification only applies to
    // bank-transfer orders in the first place.
    if (paymentStatus === "verified") {
      conditions.push(sql`${orders.verifiedBy} IS NOT NULL`);
    } else if (paymentStatus === "rejected") {
      conditions.push(sql`${orders.rejectedBy} IS NOT NULL AND ${orders.verifiedBy} IS NULL`);
    } else if (paymentStatus === "awaiting_verification") {
      conditions.push(eq(orders.status, "awaiting_payment_verification"));
    } else if (paymentStatus === "not_applicable") {
      conditions.push(sql`${orders.verifiedBy} IS NULL AND ${orders.rejectedBy} IS NULL AND ${orders.status} != 'awaiting_payment_verification'`);
    }

    if (dateFrom) {
      conditions.push(gte(orders.createdAt, String(dateFrom)));
    }
    if (dateTo) {
      // Include the entire end date, not just up to midnight.
      conditions.push(lte(orders.createdAt, String(dateTo) + "T23:59:59.999Z"));
    }

    // Exact match on a specific batch's identity -- deliberately separate
    // from the dateFrom/dateTo range above, since a batch's date/time and
    // an order's createdAt are genuinely different things (someone can
    // place an order at midnight for a 1pm batch).
    if (batchDate) {
      conditions.push(eq(orders.batchDate, String(batchDate)));
    }
    if (batchTime) {
      conditions.push(eq(orders.batchTime, String(batchTime)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalResult, matchingOrders] = await Promise.all([
      db.select({ value: count() }).from(orders).where(whereClause),
      db.select().from(orders).where(whereClause).orderBy(desc(orders.createdAt)).limit(pageSizeNum).offset((pageNum - 1) * pageSizeNum),
    ]);

    const totalCount = Number(totalResult[0]?.value || 0);

    // Attach items for just this page's orders -- not the whole dataset.
    let itemsByOrder: Record<string, any[]> = {};
    if (matchingOrders.length > 0) {
      const orderIds = matchingOrders.map(o => o.id);
      const items = await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds));
      for (const item of items) {
        if (!itemsByOrder[item.orderId]) itemsByOrder[item.orderId] = [];
        itemsByOrder[item.orderId].push(item);
      }
    }

    res.json({
      orders: matchingOrders.map(o => ({ ...o, items: itemsByOrder[o.id] || [] })),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSizeNum)),
    });
  } catch (error: any) {
    console.error("Order search failed:", error);
    res.status(500).json({ error: "Failed to search orders." });
  }
});

// Full orders dataset -- used by Master Orders and Payout Approvals,
// fetched only when those specific pages are opened rather than bundled
// into every /api/sync/load call regardless of which page someone is
// on. This is the piece that was previously making the whole app wait
// on every order ever created just to render anything at all.
// Master Orders tab counts -- decoupled from whatever's actually loaded
// client-side, so the badges stay accurate regardless of dataset size.
// Each query mirrors that specific tab's exact client-side filter logic.
app.get("/api/admin/orders-tab-counts", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const [
      allResult,
      standardResult,
      receiptPickupResult,
      verificationResult,
      batchActiveResult,
      cancelledResult,
    ] = await Promise.all([
      db.select({ value: count() }).from(orders),
      // Matches standardOrders: not receipt_pickup, not awaiting
      // verification, not cancelled, and not an active (undelivered)
      // batch order -- delivered batch orders count as standard.
      db.select({ value: count() }).from(orders).where(
        sql`${orders.orderType} != 'receipt_pickup'
          AND ${orders.status} != 'awaiting_payment_verification'
          AND ${orders.status} != 'cancelled'
          AND NOT (${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL AND ${orders.status} != 'delivered')`
      ),
      // Matches receiptPickupOrders: same active-batch exclusion applies.
      db.select({ value: count() }).from(orders).where(
        sql`${orders.orderType} = 'receipt_pickup'
          AND ${orders.status} != 'cancelled'
          AND ${orders.status} != 'awaiting_payment_verification'
          AND NOT (${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL AND ${orders.status} != 'delivered')`
      ),
      db.select({ value: count() }).from(orders).where(eq(orders.status, "awaiting_payment_verification")),
      db.select({ value: count() }).from(orders).where(
        sql`${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL
          AND ${orders.status} NOT IN ('delivered', 'cancelled', 'awaiting_payment_verification')`
      ),
      db.select({ value: count() }).from(orders).where(eq(orders.status, "cancelled")),
    ]);

    res.json({
      all: Number(allResult[0]?.value || 0),
      standard: Number(standardResult[0]?.value || 0),
      receiptPickup: Number(receiptPickupResult[0]?.value || 0),
      paymentVerification: Number(verificationResult[0]?.value || 0),
      batchActive: Number(batchActiveResult[0]?.value || 0),
      cancelled: Number(cancelledResult[0]?.value || 0),
    });
  } catch (error: any) {
    console.error("Failed to load order tab counts:", error);
    res.status(500).json({ error: "Failed to load order counts." });
  }
});

// Master Orders tab content, paginated -- returns one page of a specific
// tab's rows, using the exact same filter logic as orders-tab-counts
// above (kept in sync deliberately, since a mismatch between the count
// shown and the rows returned would be confusing). Separate from the
// general orders-search endpoint so nothing about that already-working
// free-text search feature is touched by this.
app.get("/api/admin/orders-by-tab", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const { tab = "all", page = "1", pageSize = "25" } = req.query;
    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const pageSizeNum = Math.min(100, Math.max(1, parseInt(pageSize as string, 10) || 25));

    let whereClause: any = undefined;
    switch (tab) {
      case "standard":
        whereClause = sql`${orders.orderType} != 'receipt_pickup'
          AND ${orders.status} != 'awaiting_payment_verification'
          AND ${orders.status} != 'cancelled'
          AND NOT (${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL AND ${orders.status} != 'delivered')`;
        break;
      case "receipt_pickup":
        whereClause = sql`${orders.orderType} = 'receipt_pickup'
          AND ${orders.status} != 'cancelled'
          AND ${orders.status} != 'awaiting_payment_verification'
          AND NOT (${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL AND ${orders.status} != 'delivered')`;
        break;
      case "payment_verification":
        whereClause = eq(orders.status, "awaiting_payment_verification");
        break;
      case "batch_active":
        whereClause = sql`${orders.batchDate} IS NOT NULL AND ${orders.batchTime} IS NOT NULL
          AND ${orders.status} NOT IN ('delivered', 'cancelled', 'awaiting_payment_verification')`;
        break;
      case "cancelled":
        whereClause = eq(orders.status, "cancelled");
        break;
      case "all":
      default:
        whereClause = undefined;
        break;
    }

    const [totalResult, matchingOrders] = await Promise.all([
      db.select({ value: count() }).from(orders).where(whereClause),
      db.select().from(orders).where(whereClause).orderBy(desc(orders.createdAt)).limit(pageSizeNum).offset((pageNum - 1) * pageSizeNum),
    ]);

    const totalCount = Number(totalResult[0]?.value || 0);

    let itemsByOrder: Record<string, any[]> = {};
    if (matchingOrders.length > 0) {
      const orderIds = matchingOrders.map(o => o.id);
      const items = await db.select().from(orderItems).where(inArray(orderItems.orderId, orderIds));
      for (const item of items) {
        if (!itemsByOrder[item.orderId]) itemsByOrder[item.orderId] = [];
        itemsByOrder[item.orderId].push(item);
      }
    }

    res.json({
      orders: matchingOrders.map(o => ({ ...o, items: itemsByOrder[o.id] || [] })),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSizeNum)),
    });
  } catch (error: any) {
    console.error("Failed to load order tab page:", error);
    res.status(500).json({ error: "Failed to load orders." });
  }
});

// Any logged-in person's own orders -- customer, vendor, rider, employee,
// or admin, doesn't matter. Deliberately requires NO admin permission at
// all, since "can I see my own orders" isn't an admin-dashboard concern,
// it's a basic account right every logged-in person has. This exists
// specifically because /api/admin/orders-full (used for the actual admin
// order-management dashboards) is gated by manage_orders, which correctly
// keeps most staff out of the full cross-platform order list -- but an
// employee without that permission still needs to see orders THEY
// personally placed as a customer, and that's a completely different,
// unrelated need from viewing everyone else's orders.
app.get("/api/my-orders", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    if (!reqUser) {
      return res.status(401).json({ error: "Unauthorized: Please log in." });
    }

    const myOrders = await db.select().from(orders).where(eq(orders.customerId, reqUser.id)).orderBy(desc(orders.createdAt));
    const myOrderIds = myOrders.map(o => o.id);
    const myOrderItems = myOrderIds.length > 0
      ? await db.select().from(orderItems).where(inArray(orderItems.orderId, myOrderIds))
      : [];

    const itemsByOrder: Record<string, any[]> = {};
    for (const item of myOrderItems) {
      if (!itemsByOrder[item.orderId]) itemsByOrder[item.orderId] = [];
      itemsByOrder[item.orderId].push(item);
    }

    res.json({ orders: myOrders.map(o => ({ ...o, items: itemsByOrder[o.id] || [] })) });
  } catch (error: any) {
    console.error("Failed to load own orders:", error);
    res.status(500).json({ error: "Failed to load your orders." });
  }
});

// Proxies access to a private-bucket receipt/voucher image. The database
// never stores a raw R2 URL for these -- it stores a URL pointing back at
// this exact endpoint (see uploadPrivateImage in src/server/r2.ts), so
// every existing <img src={...}> across the app keeps working completely
// unchanged. This generates a fresh, short-lived signed URL on every
// request, then fetches the image bytes SERVER-SIDE and streams them
// straight to the response -- deliberately not a redirect to R2's own
// domain. A redirect would mean the browser's own fetch() call has to
// follow a cross-origin hop to R2, which CSP's connect-src then has to
// know about and explicitly allow -- and R2's exact signed-URL domain
// format isn't guaranteed to stay the same. Streaming the bytes through
// this server instead means the browser only ever talks to this app's
// own domain, so it works regardless of CSP or whatever URL shape R2
// happens to generate.
app.get("/api/r2/private-image", verifyTokenOptional, async (req: any, res: any) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Please log in to view this image." });
    }
    const key = String(req.query.key || "");
    if (!key) {
      return res.status(400).json({ error: "Missing image key." });
    }
    const signedUrl = await getSignedPrivateUrl(key);
    if (!signedUrl) {
      return res.status(404).json({ error: "Image not found or storage not configured." });
    }

    const r2Response = await fetch(signedUrl);
    if (!r2Response.ok || !r2Response.body) {
      return res.status(502).json({ error: "Failed to fetch image from storage." });
    }

    res.setHeader("Content-Type", r2Response.headers.get("content-type") || "application/octet-stream");
    const contentLength = r2Response.headers.get("content-length");
    if (contentLength) res.setHeader("Content-Length", contentLength);
    // Short cache -- long enough to avoid re-fetching on every re-render
    // of the same page, short enough that a receipt resubmission or any
    // future access-control change takes effect quickly.
    res.setHeader("Cache-Control", "private, max-age=60");

    const reader = r2Response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (error: any) {
    console.error("Failed to serve private image:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to load image." });
    } else {
      res.end();
    }
  }
});

app.get("/api/admin/orders-full", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const [allOrders, allOrderItems] = await Promise.all([
      db.select().from(orders).orderBy(desc(orders.createdAt)),
      db.select().from(orderItems),
    ]);

    const itemsByOrder: Record<string, any[]> = {};
    for (const item of allOrderItems) {
      if (!itemsByOrder[item.orderId]) itemsByOrder[item.orderId] = [];
      itemsByOrder[item.orderId].push(item);
    }

    res.json({ orders: allOrders.map(o => ({ ...o, items: itemsByOrder[o.id] || [] })) });
  } catch (error: any) {
    console.error("Failed to load full orders dataset:", error);
    res.status(500).json({ error: "Failed to load orders." });
  }
});

// Full users dataset -- used by Manage Users, Manage Vendors, and Manage
// Riders (the latter two need it to show each vendor/rider's owning
// account's contact details). PIN deliberately excluded, matching the
// existing admin bulk-user query pattern.
// One-time migration: moves existing base64 images (products, vendors,
// receipts, branding settings) out of the database and into R2. Runs in
// small batches per call, on purpose -- Vercel's serverless functions
// have a real execution time limit, and this app just went through a
// real outage from exceeding platform limits once already, so this is
// deliberately conservative rather than trying to process everything in
// one long-running request. The admin UI calls this repeatedly until it
// reports done, showing progress between each batch.
app.post("/api/admin/migrate-images-to-r2", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    if (!isPublicR2Configured() || !isPrivateR2Configured()) {
      return res.status(400).json({ error: "R2 isn't fully configured yet -- check that all environment variables are set in Vercel." });
    }

    const BATCH_SIZE = 15;
    let migratedThisBatch = 0;
    const errors: string[] = [];

    const productRows = await db.select().from(products).where(sql`${products.image} LIKE 'data:%'`).limit(BATCH_SIZE);
    for (const p of productRows) {
      if (migratedThisBatch >= BATCH_SIZE) break;
      const newUrl = await uploadPublicImage(p.image, "products");
      if (newUrl) {
        await db.update(products).set({ image: newUrl }).where(eq(products.id, p.id));
        migratedThisBatch++;
      } else {
        errors.push(`Product ${p.id}: upload failed`);
      }
    }

    if (migratedThisBatch < BATCH_SIZE) {
      const vendorRows = await db.select().from(vendors).where(or(sql`${vendors.image} LIKE 'data:%'`, sql`${vendors.coverImage} LIKE 'data:%'`)).limit(BATCH_SIZE - migratedThisBatch);
      for (const v of vendorRows) {
        if (migratedThisBatch >= BATCH_SIZE) break;
        const updates: any = {};
        if (v.image?.startsWith("data:")) {
          const newUrl = await uploadPublicImage(v.image, "vendors");
          if (newUrl) { updates.image = newUrl; } else { errors.push(`Vendor ${v.id} logo: upload failed`); }
        }
        if (v.coverImage?.startsWith("data:")) {
          const newUrl = await uploadPublicImage(v.coverImage, "vendors");
          if (newUrl) { updates.coverImage = newUrl; } else { errors.push(`Vendor ${v.id} cover: upload failed`); }
        }
        if (Object.keys(updates).length > 0) {
          await db.update(vendors).set(updates).where(eq(vendors.id, v.id));
          migratedThisBatch++;
        }
      }
    }

    if (migratedThisBatch < BATCH_SIZE) {
      const orderRows = await db.select().from(orders).where(or(sql`${orders.paymentReceiptUrl} LIKE 'data:%'`, sql`${orders.receiptImageOrQr} LIKE 'data:%'`)).limit(BATCH_SIZE - migratedThisBatch);
      for (const o of orderRows) {
        if (migratedThisBatch >= BATCH_SIZE) break;
        const updates: any = {};
        if (o.paymentReceiptUrl?.startsWith("data:")) {
          const newUrl = await uploadPrivateImage(o.paymentReceiptUrl, "receipts");
          if (newUrl) { updates.paymentReceiptUrl = newUrl; } else { errors.push(`Order ${o.id} receipt: upload failed`); }
        }
        if (o.receiptImageOrQr?.startsWith("data:")) {
          const newUrl = await uploadPrivateImage(o.receiptImageOrQr, "receipts");
          if (newUrl) { updates.receiptImageOrQr = newUrl; } else { errors.push(`Order ${o.id} voucher: upload failed`); }
        }
        if (Object.keys(updates).length > 0) {
          await db.update(orders).set(updates).where(eq(orders.id, o.id));
          migratedThisBatch++;
        }
      }
    }

    if (migratedThisBatch < BATCH_SIZE) {
      const settingRows = await db.select().from(systemSettings).where(
        or(
          and(eq(systemSettings.key, "brandLogo"), sql`${systemSettings.value} LIKE 'data:%'`),
          and(eq(systemSettings.key, "popupImage"), sql`${systemSettings.value} LIKE 'data:%'`),
          and(eq(systemSettings.key, "heroBanner"), sql`${systemSettings.value} LIKE '%"image":"data:%'`)
        )
      ).limit(BATCH_SIZE - migratedThisBatch);
      for (const s of settingRows) {
        if (migratedThisBatch >= BATCH_SIZE) break;
        const resolvedValue = await resolveSettingImageUpload(s.key, s.value);
        if (resolvedValue !== s.value) {
          await db.update(systemSettings).set({ value: resolvedValue }).where(eq(systemSettings.key, s.key));
          migratedThisBatch++;
        } else {
          errors.push(`Setting ${s.key}: upload failed`);
        }
      }
    }

    const [remainingProducts, remainingVendors, remainingOrders, remainingSettings] = await Promise.all([
      db.select({ c: count() }).from(products).where(sql`${products.image} LIKE 'data:%'`),
      db.select({ c: count() }).from(vendors).where(or(sql`${vendors.image} LIKE 'data:%'`, sql`${vendors.coverImage} LIKE 'data:%'`)),
      db.select({ c: count() }).from(orders).where(or(sql`${orders.paymentReceiptUrl} LIKE 'data:%'`, sql`${orders.receiptImageOrQr} LIKE 'data:%'`)),
      db.select({ c: count() }).from(systemSettings).where(
        or(
          and(eq(systemSettings.key, "brandLogo"), sql`${systemSettings.value} LIKE 'data:%'`),
          and(eq(systemSettings.key, "popupImage"), sql`${systemSettings.value} LIKE 'data:%'`),
          and(eq(systemSettings.key, "heroBanner"), sql`${systemSettings.value} LIKE '%"image":"data:%'`)
        )
      ),
    ]);
    const remaining = Number(remainingProducts[0]?.c || 0) + Number(remainingVendors[0]?.c || 0) + Number(remainingOrders[0]?.c || 0) + Number(remainingSettings[0]?.c || 0);

    res.json({ migratedThisBatch, remaining, done: remaining === 0, errors });
  } catch (error: any) {
    console.error("Image migration batch failed:", error);
    res.status(500).json({ error: "Migration batch failed. Please try again." });
  }
});

app.get("/api/admin/users-full", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    // This feeds Manage Vendors and Manage Riders too (shown in each
    // vendor/rider's owning account details), and now also the customer
    // profile popup on Manage Orders -- so any of these three permissions
    // is enough, matching who legitimately needs it. Manage Users itself
    // has no dedicated permission at all, so that specific page stays
    // effectively full-admin-only.
    if (!isAdmin && !(await hasPermission(reqUser, "manage_vendors")) && !(await hasPermission(reqUser, "manage_riders")) && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const allUsers = await db.select({
      id: users.id,
      email: users.email,
      name: users.name,
      phone: users.phone,
      role: users.role,
      gender: users.gender,
      createdAt: users.createdAt,
      roles: users.roles,
    }).from(users);

    res.json({ users: allUsers });
  } catch (error: any) {
    console.error("Failed to load full users dataset:", error);
    res.status(500).json({ error: "Failed to load users." });
  }
});

// Delivered orders only -- for Payout Approvals specifically, which only
// ever needs completed orders to calculate what's owed. A meaningfully
// smaller, more targeted fetch than the full orders dataset above.
app.get("/api/admin/orders-delivered", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
      return res.status(403).json({ error: "Forbidden: Admin access required." });
    }

    const deliveredOrders = await db.select().from(orders).where(eq(orders.status, "delivered")).orderBy(desc(orders.createdAt));
    res.json({ orders: deliveredOrders });
  } catch (error: any) {
    console.error("Failed to load delivered orders:", error);
    res.status(500).json({ error: "Failed to load orders." });
  }
});

app.get("/api/admin/dashboard-stats", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const isAdmin = reqUser?.role === "admin" || reqUser?.roles?.includes("admin");
    if (!reqUser) {
      return res.status(401).json({ error: "Unauthorized: Please log in." });
    }
    // Full admin sees everything unconditionally. An employee sees this
    // overview if they manage at least one operational area (orders,
    // vendors, riders) -- the dashboard is a landing page relevant to
    // that work, not a separate, standalone permission of its own.
    if (!isAdmin) {
      const canView = (await hasPermission(reqUser, "manage_orders"))
        || (await hasPermission(reqUser, "manage_vendors"))
        || (await hasPermission(reqUser, "manage_riders"));
      if (!canView) {
        return res.status(403).json({ error: "Forbidden: Admin access required." });
      }
    }

    const [
      totalOrdersResult,
      activeDeliveriesResult,
      pendingActionResult,
      deliveredOrdersFees,
      totalCustomersResult,
      vendorStatusCounts,
      riderStatusCounts,
      commissionSettings,
    ] = await Promise.all([
      db.select({ value: count() }).from(orders),
      db.select({ value: count() }).from(orders).where(
        inArray(orders.status, ["accepted", "preparing", "ready", "out_for_delivery"])
      ),
      // Matches the sidebar badge's definition exactly: anything not yet
      // delivered or cancelled still needs attention -- broader than
      // activeDeliveriesResult above, which is specifically "actively
      // being fulfilled" (excludes pending/awaiting-verification).
      db.select({ value: count() }).from(orders).where(
        sql`${orders.status} NOT IN ('delivered', 'cancelled')`
      ),
      // Only the two columns actually needed for the GMV + rider-commission
      // calculation, only for delivered orders — not the full 27-column
      // table for every order regardless of status.
      db.select({ totalAmount: orders.totalAmount, deliveryFee: orders.deliveryFee })
        .from(orders)
        .where(eq(orders.status, "delivered")),
      db.select({ value: count() }).from(users).where(
        or(eq(users.role, "customer"), sql`${users.roles} @> '["customer"]'::jsonb`)
      ),
      db.select({ status: vendors.status, value: count() }).from(vendors).groupBy(vendors.status),
      db.select({ status: riders.status, value: count() }).from(riders).groupBy(riders.status),
      db.select().from(systemSettings).where(
        inArray(systemSettings.key, ["platformCommissionRate", "riderCommissionType", "riderCommissionValue"])
      ),
    ]);

    const settingsMap: Record<string, string> = {};
    for (const s of commissionSettings) settingsMap[s.key] = s.value;
    const platformCommissionRate = Number(settingsMap.platformCommissionRate || 15);
    const riderCommissionType = settingsMap.riderCommissionType || "percentage";
    const riderCommissionValue = Number(settingsMap.riderCommissionValue ?? 20);

    const gmv = deliveredOrdersFees.reduce((sum, o) => sum + (o.totalAmount ?? 0), 0);
    const vendorCommission = gmv * (platformCommissionRate / 100);
    const totalRiderCommissions = deliveredOrdersFees.reduce((sum, o) => {
      const deliveryFee = o.deliveryFee ?? 750;
      const netFee = riderCommissionType === "flat"
        ? Math.max(0, deliveryFee - riderCommissionValue)
        : Math.max(0, deliveryFee - (deliveryFee * riderCommissionValue) / 100);
      return sum + (deliveryFee - netFee);
    }, 0);
    const commission = vendorCommission + totalRiderCommissions;

    const vendorCounts = { pending: 0, approved: 0, suspended: 0, total: 0 };
    for (const row of vendorStatusCounts) {
      const c = Number(row.value);
      vendorCounts.total += c;
      if (row.status === "pending") vendorCounts.pending = c;
      if (row.status === "approved") vendorCounts.approved = c;
      if (row.status === "suspended") vendorCounts.suspended = c;
    }

    const riderCounts = { pending: 0, approved: 0, suspended: 0, total: 0 };
    for (const row of riderStatusCounts) {
      const c = Number(row.value);
      riderCounts.total += c;
      if (row.status === "pending") riderCounts.pending = c;
      if (row.status === "approved") riderCounts.approved = c;
      if (row.status === "suspended") riderCounts.suspended = c;
    }

    res.json({
      totalOrdersCount: Number(totalOrdersResult[0]?.value || 0),
      activeDeliveriesCount: Number(activeDeliveriesResult[0]?.value || 0),
      pendingActionCount: Number(pendingActionResult[0]?.value || 0),
      totalCustomersCount: Number(totalCustomersResult[0]?.value || 0),
      gmv,
      commission,
      totalVendorApplications: vendorCounts.total,
      pendingApprovalVendors: vendorCounts.pending,
      approvedVendorsCount: vendorCounts.approved,
      suspendedVendorsCount: vendorCounts.suspended,
      totalRiderApplications: riderCounts.total,
      pendingApprovalRiders: riderCounts.pending,
      approvedRidersCount: riderCounts.approved,
      suspendedRidersCount: riderCounts.suspended,
    });
  } catch (error: any) {
    console.error("Dashboard stats failed:", error);
    res.status(500).json({ error: "Failed to load dashboard stats." });
  }
});

app.get("/api/sync/version", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const versionRow = await db.select().from(systemSettings).where(eq(systemSettings.key, "dataVersion")).limit(1);
    res.json({ version: versionRow.length > 0 ? versionRow[0].value : "0" });
  } catch (error: any) {
    console.error("Version check failed:", error);
    res.status(500).json({ error: "Failed to check data version." });
  }
});

// Settings-table rows that hold secrets/one-time codes and must never
// leave the server.
const PRIVATE_SETTING_PREFIXES = ["pin_reset_", "device_verify_", "bf_"];
function isPrivateSettingKey(key: string): boolean {
  return PRIVATE_SETTING_PREFIXES.some(p => key.startsWith(p));
}

// Payment gateway secret keys were also sent to every visitor. Only full
// admins (who edit them) get the secret; everyone else gets the public
// bank/transfer details they actually need at checkout.
function publicGatewayView(gw: any, isAdmin: boolean) {
  if (isAdmin) return gw;
  const { secretKey, ...rest } = gw;
  return { ...rest, secretKey: null };
}

// 2. Database Synchronization Endpoint: LOAD
// ONE restaurant per account (the vendor dashboard can only show one).
// To allow owners several restaurants later, set
// ALLOW_MULTIPLE_RESTAURANTS=true in .env -- and add a restaurant switcher.
const ONE_RESTAURANT_PER_ACCOUNT = process.env.ALLOW_MULTIPLE_RESTAURANTS !== "true";
async function otherVendorOf(userId: string | null | undefined, proposedId: string): Promise<any | null> {
  if (!ONE_RESTAURANT_PER_ACCOUNT || !userId) return null;
  const byId = (await db.select({ id: vendors.id }).from(vendors).where(eq(vendors.id, proposedId)).limit(1))[0];
  if (byId) return null; // editing an existing restaurant: fine
  return (await db.select().from(vendors).where(eq(vendors.userId, userId)).orderBy(vendors.createdAt).limit(1))[0] || null;
}

// ONE rider profile per account. Apps create a profile with a fresh id;
// if this person already has one, that existing profile is used instead
// (two profiles split jobs, deliveries and earnings between them).
async function existingRiderIdFor(userId: string | null | undefined, proposedId: string): Promise<{ id: string; existing: any | null }> {
  const byId = (await db.select().from(riders).where(eq(riders.id, proposedId)).limit(1))[0];
  if (byId) return { id: byId.id, existing: byId };
  if (!userId) return { id: proposedId, existing: null };
  const byUser = (await db.select().from(riders).where(eq(riders.userId, userId)).orderBy(riders.createdAt).limit(1))[0];
  return byUser ? { id: byUser.id, existing: byUser } : { id: proposedId, existing: null };
}

// The orders a rider needs: every order assigned to any of this person's
// approved rider profiles, plus open jobs (food READY with no rider, and
// receipt-pickup errands waiting for a rider). The customer's phone is
// removed wherever the rider has no current need for it.
async function loadRiderJobsFor(userId: string): Promise<any[]> {
  const myRiderRecords = await db.select({ id: riders.id, status: riders.status }).from(riders).where(eq(riders.userId, userId));
  const myApprovedRiderIds = myRiderRecords.filter((r: any) => r.status === "approved").map((r: any) => r.id);
  if (myApprovedRiderIds.length === 0) return [];
  const rows = await db.select().from(orders).where(
    or(
      inArray(orders.riderId, myApprovedRiderIds),
      and(isNull(orders.riderId), eq(orders.status, "ready")),
      and(isNull(orders.riderId), eq(orders.orderType, "receipt_pickup"), eq(orders.status, "pending"))
    )
  ).orderBy(desc(orders.createdAt)).limit(400);
  return rows.map((ro: any) => {
    const active = ro.riderId && !["delivered", "cancelled"].includes(ro.status);
    return active ? ro : { ...ro, customerPhone: "" };
  });
}

app.get("/api/sync/load", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    
    // Always load public baseline data. These 7 queries have no
    // interdependency, so they run concurrently instead of one at a time —
    // this was previously 7 sequential round-trips before even reaching
    // user-specific data.
    const [
      allVendors,
      allProducts,
      allPaymentGateways,
      allExtremeLocationTiers,
      allExtremeLocations,
      allSystemSettings,
      allReviews,
    ] = await Promise.all([
      db.select().from(vendors),
      db.select().from(products).orderBy(products.priority, products.name),
      db.select().from(paymentGateways),
      db.select().from(extremeLocationTiers),
      db.select().from(extremeLocations),
      db.select().from(systemSettings),
      db.select().from(reviews),
    ]);

    let allUsers: any[] = [];
    let allOrders: any[] = [];
    let allOrderItems: any[] = [];
    let allRiders: any[] = [];
    let allSavedAddresses: any[] = [];
    let allEmployees: any[] = [];
    let allWalletTransactions: any[] = [];
    let allAppNotifications: any[] = [];

    if (isAdmin) {
      // Users, orders, and order-items used to be bundled into this bulk
      // load for every admin session regardless of which page they were
      // on -- meaning the whole app waited on every order and user ever
      // created just to render anything at all. Each now has its own
      // dedicated, on-demand endpoint (/api/admin/orders-full,
      // /api/admin/users-full, /api/admin/orders-delivered), fetched only
      // when the specific page that needs it is actually opened, and
      // every dependent surface (Master Orders, Manage Users, Manage
      // Vendors, Manage Riders, Payout Approvals, the sidebar badge) has
      // already been wired up to fetch its own copy independently and
      // verified working before this line changed.
      [
        allRiders,
        allSavedAddresses,
        allEmployees,
        allWalletTransactions,
        allAppNotifications,
      ] = await Promise.all([
        db.select().from(riders),
        db.select().from(userSavedAddresses),
        db.select().from(employees),
        db.select().from(walletTransactions),
        // Newest first and capped -- this was every notification ever sent.
        db.select().from(appNotifications).orderBy(desc(appNotifications.createdAt)).limit(500),
      ]);
    } else if (reqUser) {
      // Regular user / Vendor / Rider - Tenant Isolation.
      // userVendor is derived synchronously from allVendors (already loaded
      // above), so it's available before firing off this batch — only the
      // order-items query genuinely has to wait, since it needs the
      // resolved order IDs first.
      const userVendor = allVendors.find(v => v.userId === reqUser.id);

      const ordersFilter = userVendor
        ? sql`${orders.customerId} = ${reqUser.id} OR ${orders.vendorId} = ${userVendor.id}`
        : eq(orders.customerId, reqUser.id);

      [
        allUsers,
        allOrders,
        allRiders,
        allSavedAddresses,
        allWalletTransactions,
        allAppNotifications,
      ] = await Promise.all([
        db.select().from(users).where(eq(users.id, reqUser.id)),
        db.select().from(orders).where(ordersFilter).orderBy(desc(orders.createdAt)),
        // Always the person's own rider profile(s), even before they have
        // the rider role -- otherwise the app didn't know an application
        // was pending and let them apply again (a duplicate profile).
        db.select().from(riders).where(eq(riders.userId, reqUser.id)),
        db.select().from(userSavedAddresses).where(eq(userSavedAddresses.userId, reqUser.id)),
        db.select().from(walletTransactions).where(eq(walletTransactions.userId, reqUser.id)),
        // Own notifications plus platform-wide announcements ("all").
        db.select().from(appNotifications)
          .where(inArray(appNotifications.userId, [reqUser.id, "all"]))
          .orderBy(desc(appNotifications.createdAt)).limit(200),
      ]);

      // RIDERS: this load never included any rider orders, so the rider
      // portal had no job board, no active deliveries and no history. Add
      // (a) every order assigned to this rider and (b) open jobs waiting
      // for a rider -- with the customer's phone removed wherever the
      // rider has no current need for it (unclaimed jobs, finished ones).
      const seen = new Set(allOrders.map((o: any) => o.id));
      for (const ro of await loadRiderJobsFor(reqUser.id)) {
        if (!seen.has(ro.id)) allOrders.push(ro);
      }

      if (allOrders.length > 0) {
        const orderIds = allOrders.map(o => o.id);
        allOrderItems = await db.select().from(orderItems).where(sql`${orderItems.orderId} IN (${sql.join(orderIds, sql`, `)})`);
      }
    }

    // An employee's own session never receives the full employees list
    // (that's admin-only, deliberately, so no employee can see everyone
    // else's permissions/data). But the sidebar still needs to know THEIR
    // OWN department/permissions to decide what to show them -- this is a
    // narrow, safe self-lookup (only ever returns the requester's own
    // record, never anyone else's), independent of the admin-only bulk list.
    // ADMIN + RIDER on one account: the admin branch above loads no orders
    // (admin pages fetch their own), so the Rider view had an empty job
    // board and lost its active deliveries on every reopen. Send this
    // person's rider jobs too; the app merges them (ordersOmitted below).
    if (isAdmin && reqUser) {
      const riderJobs = await loadRiderJobsFor(reqUser.id);
      if (riderJobs.length > 0) {
        allOrders = riderJobs;
        allOrderItems = await db.select().from(orderItems).where(inArray(orderItems.orderId, riderJobs.map((o: any) => o.id)));
      }
    }

    let myEmployeeProfile: any = null;
    if (!isAdmin && reqUser && (reqUser.role === "employee" || reqUser.roles?.includes("employee"))) {
      const ownRecord = await db.select().from(employees)
        .where(sql`${employees.id} = ${reqUser.id} OR lower(${employees.email}) = ${String(reqUser.email || "").toLowerCase()}`)
        .limit(1);
      if (ownRecord.length > 0) myEmployeeProfile = ownRecord[0];
    }

    res.json({
      users: allUsers,
      vendors: allVendors,
      products: allProducts,
      // Admins get NO orders here (their pages fetch orders separately), so
      // tell the app not to replace its order list with this empty one --
      // that wiped the admin Orders page and caused "Order not found".
      ordersOmitted: !!isAdmin,
      // A token was sent but has expired / is invalid: the app renews it
      // and reloads, instead of silently showing a logged-out view.
      sessionExpired: !reqUser && !!(req as any).jwtError,
      orders: allOrders.map((o) => {
        // Attach items to orders
        const items = allOrderItems.filter((oi) => oi.orderId === o.id);
        return { ...o, items };
      }),
      riders: allRiders,
      paymentGateways: allPaymentGateways.map((gw: any) => publicGatewayView(gw, !!isAdmin)),
      savedAddresses: allSavedAddresses,
      extremeLocationTiers: allExtremeLocationTiers,
      extremeLocations: allExtremeLocations,
      employees: allEmployees,
      myEmployeeProfile,
      reviews: allReviews,
      walletTransactions: allWalletTransactions,
      notifications: allAppNotifications,
      // PRIVATE rows (PIN-reset codes, device-verification codes,
      // brute-force counters) live in this same table and were being sent
      // to EVERY visitor, logged in or not -- anyone could request a PIN
      // reset for any account and read the code straight out of this
      // response. They are never sent to any browser now, admins included.
      systemSettings: allSystemSettings.reduce((acc, setting) => {
        if (isPrivateSettingKey(setting.key)) return acc;
        acc[setting.key] = setting.value;
        return acc;
      }, {} as Record<string, string>),
      configurationVersion: allSystemSettings.find((s) => s.key === "configurationVersion")?.value || "1",
      generationTimestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Failed to load sync data from Cloud SQL:", error);
    res.status(500).json({ error: "Failed to load database. Please try again later." });
  }
});

// Admin-only: view the audit trail. Supports optional ?resource= filtering
// (e.g. a specific vendor/rider ID) so the admin panel can show "history
// for this application" as well as the full platform-wide log.
app.get("/api/admin/audit-logs", verifyTokenOptional, async (req: any, res) => {
  try {
    const reqUser = req.user;
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));
    if (!isAdmin) {
      return res.status(403).json({ error: "Unauthorized: Admins only." });
    }

    const resourceFilter = typeof req.query.resource === "string" ? req.query.resource : null;
    const rows = resourceFilter
      ? await db.select().from(auditLogs).where(eq(auditLogs.resource, resourceFilter))
      : await db.select().from(auditLogs);

    // Newest first, and attach the admin's name/email for readability
    // instead of forcing the UI to cross-reference user IDs itself.
    const sorted = rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const actorIds = [...new Set(sorted.map(r => r.userId))];
    const actors = actorIds.length > 0
      ? await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, actorIds))
      : [];
    const actorMap = new Map(actors.map(a => [a.id, a]));

    res.json({
      logs: sorted.map(r => ({
        ...r,
        actorName: actorMap.get(r.userId)?.name || "Unknown",
        actorEmail: actorMap.get(r.userId)?.email || "",
      })),
    });
  } catch (error: any) {
    console.error("Failed to load audit logs:", error);
    res.status(500).json({ error: "Failed to load audit logs." });
  }
});

// 3. Database Synchronization Endpoint: SAVE
// A handful of systemSettings keys carry an image -- most (brandLogo,
// popupImage) store it as a flat base64 value directly, but heroBanner
// stores it nested inside a JSON-stringified config object. This handles
// both shapes uniformly: uploads to the PUBLIC bucket if genuine new
// base64 data is found, and returns the value completely unchanged for
// every other key or on any failure, so this never risks corrupting an
// unrelated setting's value.
async function resolveSettingImageUpload(key: string, value: string): Promise<string> {
  if (key === "brandLogo" || key === "popupImage") {
    return (await uploadPublicImage(value, "branding")) || value;
  }
  if (key === "heroBanner") {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed.image === "string" && parsed.image.startsWith("data:")) {
        parsed.image = (await uploadPublicImage(parsed.image, "branding")) || parsed.image;
        return JSON.stringify(parsed);
      }
    } catch {
      // Not valid JSON, or no image field -- leave completely untouched.
    }
  }
  return value;
}

app.post("/api/sync/save", verifyTokenOptional, async (req, res) => {
  try {
    const { type, payload } = req.body;
    const reqUser = (req as any).user;
    // Populated by specific cases (e.g. ORDER_UPSERT) so the client can sync
    // its local state to exactly what the server actually confirmed/saved,
    // rather than trusting its own optimistic copy of the payload.
    let responseExtra: any = {};

    // Secure authentication check:
    // Unauthenticated users are ONLY allowed to perform USER_UPSERT to register themselves,
    // or perform bulk seeding if the database is completely empty.
    
    const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
    const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.role === "admin" || reqUser.role === "super_admin" || superAdminEmails.includes(reqUser.email));

    // Secure admin-only operations:
    const adminOnlyActions = [
      "SYSTEM_SETTING_UPSERT", "PAYMENT_GATEWAYS_BULK", "EXTREME_LOCATION_TIERS_BULK", 
      "EXTREME_LOCATIONS_BULK", "EMPLOYEES_BULK", "SYSTEM_SETTINGS_BULK",
      "USERS_BULK", "VENDORS_BULK", "ORDERS_BULK", "RIDERS_BULK", "PRODUCTS_BULK",
      "EXTREME_LOCATION_UPSERT", "EXTREME_LOCATION_DELETE", "EMPLOYEE_UPSERT", 
      "EMPLOYEE_DELETE", "USER_DELETE", "EMPLOYEE_CREATE", "VENDOR_CREATE"
    ];
    
    let isTargetEmpty = false;
    if (adminOnlyActions.includes(type)) {
      if (type === "USERS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(users);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "VENDORS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(vendors);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "PRODUCTS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(products);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "RIDERS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(riders);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "ORDERS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(orders);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "PAYMENT_GATEWAYS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(paymentGateways);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "EXTREME_LOCATION_TIERS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(extremeLocationTiers);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "EXTREME_LOCATIONS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(extremeLocations);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "EMPLOYEES_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(employees);
        isTargetEmpty = Number(c[0].count) === 0;
      } else if (type === "REVIEWS_BULK") {
        const c = await db.select({ count: sql<number>`count(*)` }).from(reviews);
        isTargetEmpty = Number(c[0].count) === 0;
      }
    }

    if (!reqUser && type !== "USER_UPSERT" && !isTargetEmpty) {
      return res.status(401).json({ error: "Unauthorized: Please log in." });
    }

    // A handful of admin-only actions map to a specific granular employee
    // permission -- for those, an employee with that exact permission
    // passes through instead of being blanket-blocked with everyone else.
    // Everything else in adminOnlyActions has no matching permission
    // category at all (payouts, wallets, bulk imports, user deletion,
    // payment gateway config), so those stay strictly full-admin-only,
    // deliberately not opened up by this.
    const actionPermissionMap: Record<string, string> = {
      "SYSTEM_SETTING_UPSERT": "view_settings",
      "SYSTEM_SETTINGS_BULK": "view_settings",
      "EMPLOYEE_UPSERT": "manage_employees",
      "EMPLOYEE_DELETE": "manage_employees",
      "EMPLOYEE_CREATE": "manage_employees",
      "VENDOR_CREATE": "manage_vendors",
    };

    if (adminOnlyActions.includes(type) && !isAdmin && !isTargetEmpty) {
      const requiredPermission = actionPermissionMap[type];
      const permitted = requiredPermission ? await hasPermission(reqUser, requiredPermission) : false;
      if (!permitted) {
        return res.status(403).json({ error: "Forbidden: Admin access required" });
      }
    }
    if (!type || !payload) {
      return res.status(400).json({ error: "Missing type or payload" });
    }

    switch (type) {
      case "AUDIT_LOG_CREATE": {
        // Only real, verified admins can write audit entries — and the
        // "who did this" field always comes from the verified token, never
        // from whatever the client claims, so it can't be spoofed.
        if (!isAdmin) {
          return res.status(403).json({ error: "Unauthorized: Only admins can create audit log entries." });
        }
        await db.insert(auditLogs).values({
          id: payload.id || `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          userId: reqUser.id,
          action: String(payload.action || "UNKNOWN_ACTION"),
          resource: String(payload.resource || ""),
          details: payload.details ? String(payload.details) : null,
          createdAt: new Date().toISOString(),
        });
        break;
      }

      case "ORDER_REOPEN": {
        // Admin-only, matching how every other order-status action in
        // this app (verify/reject payment, force-cancel) is gated.
        if (!isAdmin) {
          return res.status(403).json({ error: "Unauthorized: Only admins can reopen orders." });
        }

        const reason = String(payload.reason || "").trim();
        if (!reason) {
          return res.status(400).json({ error: "A reason is required to reopen a cancelled order." });
        }

        const orderRows = await db.select().from(orders).where(eq(orders.id, payload.orderId)).limit(1);
        if (orderRows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        const existingOrder = orderRows[0];
        if (existingOrder.status !== "cancelled") {
          return res.status(400).json({ error: "Only cancelled orders can be reopened." });
        }

        // Deliberately restores to "pending" regardless of what the order's
        // status was before cancellation -- letting it flow through the
        // normal pipeline again from the start, rather than guessing at an
        // ambiguous prior in-progress state. This update ONLY touches
        // status -- it never touches riderPayoutStatus, vendorPayoutStatus,
        // or anything wallet/payment-related, so a payout that was already
        // released (or a payment that was already processed) before
        // cancellation can never be duplicated by reopening.
        const newStatus = "pending";
        await db.update(orders).set({ status: newStatus }).where(eq(orders.id, payload.orderId));
        // A reopened receipt pickup is an open job again: re-post it.
        if (existingOrder.orderType === "receipt_pickup" && !existingOrder.riderId) {
          postJobToRiders({ ...existingOrder, status: newStatus });
        }

        // Immutable audit trail entry. There is deliberately no endpoint
        // anywhere that edits or deletes rows in this table -- "immutable"
        // means no such code path exists, not just a permission check.
        await db.insert(auditLogs).values({
          id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          userId: reqUser.id,
          action: "ORDER_REOPENED",
          resource: payload.orderId,
          details: JSON.stringify({
            previousStatus: "cancelled",
            newStatus,
            reason,
            timestamp: new Date().toISOString(),
          }),
          createdAt: new Date().toISOString(),
        });

        responseExtra.order = { ...existingOrder, status: newStatus };
        break;
      }

      case "USERS_BULK":
        for (const u of payload) {
          await db.insert(users).values({
            id: u.id,
            email: u.email,
            name: u.name,
            phone: u.phone,
            role: u.role,
            gender: u.gender || null,
            createdAt: u.createdAt,
            pin: u.pin || null,
            roles: u.roles || null,
          }).onConflictDoUpdate({
            target: users.id,
            set: {
              email: u.email,
              name: u.name,
              phone: u.phone,
              gender: u.gender || null,
              pin: u.pin || null,
              role: u.role,
              roles: u.roles || null,
            },
          });
        }
        break;

      case "USER_UPSERT": {
        const existing = await db.select().from(users).where(eq(users.id, payload.id)).limit(1);
        const isNew = existing.length === 0;

        // Security check: Only admins can edit another user's profile. Unauthenticated users cannot edit any profile.
        if (!isNew && (!reqUser || (reqUser.id !== payload.id && !isAdmin))) {
          return res.status(403).json({ error: "Forbidden: Cannot update existing users" });
        }

        const finalRole = isAdmin ? (payload.role || "customer") : "customer";
        const finalRoles = isAdmin ? (payload.roles || ["customer"]) : ["customer"];

        const setBlock: any = {
          email: payload.email,
          name: payload.name,
          phone: payload.phone,
          gender: payload.gender || null,
        };

        if (payload.pin && (!existing[0]?.pin || existing[0]?.pin !== payload.pin)) {
          if (payload.pin.startsWith("$2a$") || payload.pin.startsWith("$2b$")) {
            setBlock.pin = payload.pin;
          } else {
            setBlock.pin = await bcrypt.hash(payload.pin, 10);
          }
        } else if (existing[0]?.pin) {
          setBlock.pin = existing[0].pin;
        }

        if (isAdmin) {
          setBlock.role = finalRole;
          setBlock.roles = finalRoles;
        }

        await db.insert(users).values({
          id: payload.id,
          email: payload.email,
          name: payload.name,
          phone: payload.phone,
          role: finalRole,
          gender: payload.gender || null,
          createdAt: payload.createdAt || new Date().toISOString(),
          pin: setBlock.pin || null,
          roles: finalRoles,
        }).onConflictDoUpdate({
          target: users.id,
          set: setBlock,
        });

        if (isNew && payload.email) {
          const headerHtml = await getEmailHeaderHtml("🎉");
          sendEmailNotification(
            payload.email,
            `Welcome to Owode Food, ${payload.name}! 🎉`,
            `
            <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
              <div style="text-align: center; margin-bottom: 24px;">
                ${headerHtml}
                <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">Welcome to Owode Food!</h2>
                <span style="font-size: 10px; color: #10b981; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">Account Successfully Registered</span>
              </div>
              <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello <strong>${payload.name}</strong>,</p>
              <p style="font-size: 14px; color: #374151; line-height: 1.6;">Thank you for registering on the <strong>Owode Food Multi-Vendor Marketplace Platform</strong> as a <strong>${payload.role}</strong>. Your account has been provisioned and is ready for use!</p>
              
              <div style="background-color: #f8fafc; border: 1px solid #f1f5f9; padding: 16px; border-radius: 12px; margin: 24px 0;">
                <span style="font-size: 11px; text-transform: uppercase; font-weight: bold; color: #64748b; display: block; margin-bottom: 8px;">Profile Credentials</span>
                <table style="width: 100%; border-collapse: collapse; font-size: 12px; color: #334155;">
                  <tr>
                    <td style="padding: 4px 0; font-weight: bold; width: 120px;">Email Profile:</td>
                    <td style="padding: 4px 0; font-family: monospace;">${payload.email}</td>
                  </tr>
                  <tr>
                    <td style="padding: 4px 0; font-weight: bold;">User Role:</td>
                    <td style="padding: 4px 0; text-transform: uppercase; font-weight: bold; color: #3b82f6;">${payload.role}</td>
                  </tr>
                  <tr>
                    <td style="padding: 4px 0; font-weight: bold;">Registered Phone:</td>
                    <td style="padding: 4px 0; font-family: monospace;">${payload.phone || "Not provided"}</td>
                  </tr>
                </table>
              </div>

              <p style="font-size: 14px; color: #374151; line-height: 1.6;">You can now fund your secure sandbox <strong>Owode Food Wallet</strong>, configure delivery addresses, browse local food vendors, and track your orders in real-time.</p>
              
              <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 24px 0;" />
              <div style="text-align: center;">
                <p style="font-size: 11px; color: #94a3b8; margin: 0;">Sent via Owode Food Core Platform Services</p>
              </div>
            </div>
            `
          ).catch(err => console.error("Error sending registration welcome email:", err));
        }

        // Return exactly what was confirmed/saved, so the client syncs its
        // local state to server truth instead of trusting its own optimistic copy.
        // The pin (bcrypt hash) is deliberately excluded — it should never be
        // sent back to or stored on the client.
        const savedUserRows = await db.select().from(users).where(eq(users.id, payload.id)).limit(1);
        if (savedUserRows.length > 0) {
          const { pin: _omitPin, ...userWithoutPin } = savedUserRows[0] as any;
          responseExtra.user = userWithoutPin;
        }
        break;
      }

      case "VENDORS_BULK":
        for (const v of payload) {
          // One restaurant per account: never create a second one here.
          const other = await otherVendorOf(v.userId, v.id);
          if (other) {
            console.warn(`[vendors] Skipped creating a second restaurant "${v.name}" for user ${v.userId} (already has "${other.name}").`);
            continue;
          }
          await db.insert(vendors).values({
            id: v.id,
            userId: v.userId,
            name: v.name,
            description: v.description,
            cuisine: v.cuisine,
            image: v.image,
            rating: Number(v.rating) || 5.0,
            address: v.address,
            status: v.status,
            createdAt: v.createdAt,
            openingTime: v.openingTime,
            closingTime: v.closingTime,
            openingDays: v.openingDays,
            coverImage: v.coverImage,
            category: v.category,
            prepTime: v.prepTime,
            deliveryFee: v.deliveryFee,
            serviceFee: v.serviceFee,
            serviceFeeType: v.serviceFeeType,
            serviceFeeValue: v.serviceFeeValue,
            commissionType: v.commissionType,
            commissionValue: v.commissionValue,
            freeDelivery: v.freeDelivery,
            batchDeliveryEnabled: v.batchDeliveryEnabled,
            batchCutoffOverrideMinutes: v.batchCutoffOverrideMinutes,
          }).onConflictDoUpdate({
            target: vendors.id,
            set: {
              userId: v.userId,
              name: v.name,
              description: v.description,
              cuisine: v.cuisine,
              image: v.image,
              rating: Number(v.rating) || 5.0,
              address: v.address,
              status: v.status,
              openingTime: v.openingTime,
              closingTime: v.closingTime,
              openingDays: v.openingDays,
              coverImage: v.coverImage,
              category: v.category,
              prepTime: v.prepTime,
              deliveryFee: v.deliveryFee,
              serviceFee: v.serviceFee,
              serviceFeeType: v.serviceFeeType,
              serviceFeeValue: v.serviceFeeValue,
              commissionType: v.commissionType,
              commissionValue: v.commissionValue,
              freeDelivery: v.freeDelivery,
              batchDeliveryEnabled: v.batchDeliveryEnabled,
              batchCutoffOverrideMinutes: v.batchCutoffOverrideMinutes,
            },
          });
        }
        break;

      case "VENDOR_UPSERT": {
        // One restaurant per account: a NEW restaurant for someone who
        // already has one is refused (re-applying after a rejection reuses it).
        let isVendorReapplication = false;
        {
          const other = await otherVendorOf(payload.userId, payload.id);
          if (other) {
            if (other.status === "rejected" && payload.userId === reqUser?.id) {
              payload.id = other.id; // re-application: same restaurant record
              isVendorReapplication = true;
            } else {
              return res.status(409).json({
                error: payload.userId === reqUser?.id
                  ? (other.status === "approved" ? "You already have a restaurant account." : "Your restaurant application is already waiting for approval.")
                  : `This person already has a restaurant (${other.name}). Each account can have one restaurant -- use a different account for another restaurant.`,
              });
            }
          }
        }
        // An employee with manage_vendors gets the same bypass as full
        // admin here -- without it, they fall through to the ownership
        // check below same as any other non-owner, and get blocked.
        if (!isAdmin && !(await hasPermission(reqUser, "manage_vendors"))) {
          if (payload.userId !== reqUser.id) return res.status(403).json({ error: "Forbidden: You do not own this account." });
          const existingVendor = await db.select().from(vendors).where(eq(vendors.id, payload.id)).limit(1);
          if (existingVendor.length > 0) {
            if (existingVendor[0].userId !== reqUser.id) return res.status(403).json({ error: "Forbidden: You do not own this account." });
            payload.status = existingVendor[0].status;
            payload.rating = existingVendor[0].rating;
            payload.commissionType = existingVendor[0].commissionType;
            payload.commissionValue = existingVendor[0].commissionValue;
            payload.userId = existingVendor[0].userId;
            // Only admin can activate or release this -- a vendor saving
            // their own settings (this same action) must never be able
            // to change it themselves, whether by accident or on purpose.
            payload.adminHoursOverrideActive = existingVendor[0].adminHoursOverrideActive;
          } else {
            payload.status = "pending";
            payload.rating = 5.0;
          }
          if (isVendorReapplication) payload.status = "pending";
        }
        // Upload to the PUBLIC bucket if these are genuine new base64
        // uploads; falls back to the original value unchanged if R2 isn't
        // configured yet, the value is already a URL (unchanged from a
        // previous save), or the upload fails for any reason.
        if (payload.image) {
          payload.image = (await uploadPublicImage(payload.image, "vendors")) || payload.image;
        }
        if (payload.coverImage) {
          payload.coverImage = (await uploadPublicImage(payload.coverImage, "vendors")) || payload.coverImage;
        }
        // Enforced server-side, not just in the vendor settings UI -- a
        // vendor must always have at least one delivery mode reachable,
        // or customers would have no way to ever check out with them.
        if (payload.batchDeliveryEnabled === false && payload.immediateDeliveryEnabled === false) {
          return res.status(400).json({ error: "At least one delivery mode (Deliver Now or Batch Delivery) must stay enabled." });
        }
        // Shop map pin. `undefined` (older app versions that don't send it)
        // leaves the saved pin untouched; null clears it.
        const vLat = payload.latitude === undefined ? undefined : (validCoord(payload.latitude, payload.longitude) ? payload.latitude : null);
        const vLng = payload.longitude === undefined ? undefined : (validCoord(payload.latitude, payload.longitude) ? payload.longitude : null);
        const vMaxKm = payload.maxDeliveryKm === undefined ? undefined
          : (typeof payload.maxDeliveryKm === "number" && payload.maxDeliveryKm > 0 && payload.maxDeliveryKm <= 100 ? payload.maxDeliveryKm : null);
        await db.insert(vendors).values({
          id: payload.id,
          userId: payload.userId,
          name: payload.name,
          description: payload.description,
          cuisine: payload.cuisine,
          image: payload.image,
          rating: Number(payload.rating) || 5.0,
          address: payload.address,
          status: payload.status,
          createdAt: payload.createdAt || new Date().toISOString(),
          openingTime: payload.openingTime,
          closingTime: payload.closingTime,
          adminHoursOverrideActive: payload.adminHoursOverrideActive,
          openingDays: payload.openingDays,
          operatingHours: payload.operatingHours,
          isTemporarilyClosed: payload.isTemporarilyClosed,
          coverImage: payload.coverImage,
          category: payload.category,
          prepTime: payload.prepTime,
          deliveryFee: payload.deliveryFee,
          serviceFee: payload.serviceFee,
          serviceFeeType: payload.serviceFeeType,
          serviceFeeValue: payload.serviceFeeValue,
          commissionType: payload.commissionType,
          commissionValue: payload.commissionValue,
          freeDelivery: payload.freeDelivery,
          batchDeliveryEnabled: payload.batchDeliveryEnabled,
          immediateDeliveryEnabled: payload.immediateDeliveryEnabled,
          batchCutoffOverrideMinutes: payload.batchCutoffOverrideMinutes,
          latitude: vLat ?? null,
          longitude: vLng ?? null,
          maxDeliveryKm: vMaxKm ?? null,
        }).onConflictDoUpdate({
          target: vendors.id,
          set: {
            userId: payload.userId,
            name: payload.name,
            description: payload.description,
            cuisine: payload.cuisine,
            image: payload.image,
            rating: Number(payload.rating) || 5.0,
            address: payload.address,
            status: payload.status,
            openingTime: payload.openingTime,
            closingTime: payload.closingTime,
            adminHoursOverrideActive: payload.adminHoursOverrideActive,
            openingDays: payload.openingDays,
            operatingHours: payload.operatingHours,
            isTemporarilyClosed: payload.isTemporarilyClosed,
            coverImage: payload.coverImage,
            category: payload.category,
            prepTime: payload.prepTime,
            deliveryFee: payload.deliveryFee,
            serviceFee: payload.serviceFee,
            serviceFeeType: payload.serviceFeeType,
            serviceFeeValue: payload.serviceFeeValue,
            commissionType: payload.commissionType,
            commissionValue: payload.commissionValue,
            freeDelivery: payload.freeDelivery,
            batchDeliveryEnabled: payload.batchDeliveryEnabled,
            immediateDeliveryEnabled: payload.immediateDeliveryEnabled,
            batchCutoffOverrideMinutes: payload.batchCutoffOverrideMinutes,
            latitude: vLat,
            longitude: vLng,
            maxDeliveryKm: vMaxKm,
          },
        });

        // Return exactly what was confirmed/saved, so the client syncs its
        // local state to server truth instead of trusting its own optimistic copy.
        const savedVendorRows = await db.select().from(vendors).where(eq(vendors.id, payload.id)).limit(1);
        if (savedVendorRows.length > 0) {
          responseExtra.vendor = savedVendorRows[0];
        }
      } break;

      case "PRODUCTS_BULK":
        for (const p of payload) {
          await db.insert(products).values({
            id: p.id,
            vendorId: p.vendorId,
            name: p.name,
            description: p.description,
            price: Math.round(p.price),
            image: p.image,
            category: p.category,
            isAvailable: p.isAvailable,
            createdAt: p.createdAt,
            addons: p.addons ? JSON.stringify(p.addons) : null,
            maxAddons: p.maxAddons,
            addonGroups: p.addonGroups ? JSON.stringify(p.addonGroups) : null,
          }).onConflictDoUpdate({
            target: products.id,
            set: {
              vendorId: p.vendorId,
              name: p.name,
              description: p.description,
              price: Math.round(p.price),
              image: p.image,
              category: p.category,
              isAvailable: p.isAvailable,
              addons: p.addons ? JSON.stringify(p.addons) : null,
              maxAddons: p.maxAddons,
              addonGroups: p.addonGroups ? JSON.stringify(p.addonGroups) : null,
            },
          });
        }
        break;

      case "PRODUCT_UPSERT": {
        const canManageAnyVendor = isAdmin || (await hasPermission(reqUser, "manage_vendors"));
        if (!canManageAnyVendor) {
          const userVendor = await db.select().from(vendors).where(eq(vendors.userId, reqUser.id)).limit(1);
          if (!userVendor.length || userVendor[0].id !== payload.vendorId) return res.status(403).json({ error: "Forbidden: Product does not belong to your vendor account." });
          
          const existingProd = await db.select().from(products).where(eq(products.id, payload.id)).limit(1);
          if (existingProd.length > 0 && existingProd[0].vendorId !== userVendor[0].id) {
             return res.status(403).json({ error: "Forbidden: Cannot modify a product owned by another vendor." });
          }
        }
        // Upload to the PUBLIC bucket if this is a genuine new base64
        // upload; falls back unchanged if R2 isn't configured, the value
        // is already a URL, or the upload fails.
        if (payload.image) {
          payload.image = (await uploadPublicImage(payload.image, "products")) || payload.image;
        }
        await db.insert(products).values({
          id: payload.id,
          vendorId: payload.vendorId,
          name: payload.name,
          description: payload.description,
          price: Math.round(payload.price),
          image: payload.image,
          category: payload.category,
          isAvailable: payload.isAvailable,
          createdAt: payload.createdAt || new Date().toISOString(),
          addons: payload.addons ? JSON.stringify(payload.addons) : null,
          maxAddons: payload.maxAddons,
          addonGroups: payload.addonGroups ? JSON.stringify(payload.addonGroups) : null,
          priority: payload.priority ?? 0,
        }).onConflictDoUpdate({
          target: products.id,
          set: {
            vendorId: payload.vendorId,
            name: payload.name,
            description: payload.description,
            price: Math.round(payload.price),
            image: payload.image,
            category: payload.category,
            isAvailable: payload.isAvailable,
            addons: payload.addons ? JSON.stringify(payload.addons) : null,
            maxAddons: payload.maxAddons,
            addonGroups: payload.addonGroups ? JSON.stringify(payload.addonGroups) : null,
            priority: payload.priority ?? 0,
          },
        });

        // Return exactly what was confirmed/saved, so the client syncs its
        // local state to server truth instead of trusting its own optimistic copy.
        const savedProductRows = await db.select().from(products).where(eq(products.id, payload.id)).limit(1);
        if (savedProductRows.length > 0) {
          responseExtra.product = savedProductRows[0];
        }
      } break;

      case "PRODUCT_DELETE": {
        if (!isAdmin) {
          const existingProd = await db.select().from(products).where(eq(products.id, payload.id)).limit(1);
          if (existingProd.length > 0) {
            const userVendor = await db.select().from(vendors).where(eq(vendors.userId, reqUser.id)).limit(1);
            if (!userVendor.length || userVendor[0].id !== existingProd[0].vendorId) return res.status(403).json({ error: "Forbidden" });
          }
        }
        await db.delete(products).where(eq(products.id, payload.id));
        responseExtra.deletedId = payload.id;
      } break;

      case "ORDERS_BULK":
        for (const o of payload) {
          await db.insert(orders).values({
            id: o.id,
            customerId: o.customerId,
            customerName: o.customerName,
            customerPhone: o.customerPhone,
            vendorId: o.vendorId,
            vendorName: o.vendorName,
            riderId: o.riderId,
            riderName: o.riderName,
            status: o.status,
            totalAmount: Math.round(o.totalAmount),
            deliveryAddress: o.deliveryAddress,
            paymentMethod: o.paymentMethod,
            createdAt: o.createdAt,
            serviceFee: o.serviceFee,
            deliveryFee: o.deliveryFee,
            tax: o.tax,
            orderType: o.orderType || "standard",
            receiptImageOrQr: o.receiptImageOrQr || null,
            receiptNote: o.receiptNote || null,
          }).onConflictDoUpdate({
            target: orders.id,
            set: {
              status: o.status,
              riderId: o.riderId,
              riderName: o.riderName,
              orderType: o.orderType || "standard",
              receiptImageOrQr: o.receiptImageOrQr || null,
              receiptNote: o.receiptNote || null,
            },
          });

          if (o.items && Array.isArray(o.items)) {
            for (const item of o.items) {
              await db.insert(orderItems).values({
                id: item.id || `${o.id}-${item.productId}`,
                orderId: o.id,
                productId: item.productId,
                name: item.name,
                price: Math.round(item.price),
                quantity: item.quantity,
                selectedAddons: item.selectedAddons || null,
              }).onConflictDoUpdate({
                target: orderItems.id,
                set: {
                  quantity: item.quantity,
                  selectedAddons: item.selectedAddons || null,
                },
              });
            }
          }
        }
        break;

      case "ORDER_UPSERT": {
        const existingOrder = await db.select().from(orders).where(eq(orders.id, payload.id)).limit(1);
        const isNew = existingOrder.length === 0;
        
        if (isNew && !isAdmin) {
          return res.status(403).json({ error: "Forbidden: Only admins can create orders directly via sync." });
        }
        
        if (isNew) {
          const vendor = await db.select().from(vendors).where(eq(vendors.id, payload.vendorId)).limit(1);
          if (vendor.length > 0) {
            if (vendor[0].status === "suspended") {
              return res.status(403).json({ error: "Restaurant is suspended and cannot accept orders at this time." });
            }
            if (!isVendorOpen(vendor[0])) {
              return res.status(403).json({ error: "Restaurant is currently closed and cannot accept new orders." });
            }
          }
        }
        
        const oldStatus = isNew ? null : existingOrder[0].status;
        const statusChanged = oldStatus !== payload.status;

        // An employee with manage_orders bypasses the ownership check
        // below the same way admin does -- direct order CREATION above
        // stays strictly admin-only regardless, since that's a different,
        // more sensitive operation than viewing/updating existing orders.
        if (!isAdmin && !(await hasPermission(reqUser, "manage_orders"))) {
          const userVendor = await db.select().from(vendors).where(eq(vendors.userId, reqUser.id)).limit(1);
          const userVendorId = userVendor.length > 0 ? userVendor[0].id : null;
          
          if (!isNew) {
            const order = existingOrder[0];
            
            // SECURITY ENFORCEMENT: Block any non-admin from modifying an order awaiting verification
            // EXCEPT for the customer updating their receipt (which triggers a state reset)
            if (order.status === "awaiting_payment_verification") {
              const isCustomerUploadingReceipt = payload.customerId === reqUser.id && payload.paymentReceiptUrl !== undefined;
              if (!isCustomerUploadingReceipt) {
                return res.status(403).json({ error: "Forbidden: Order is locked awaiting payment verification." });
              }
            }
            
            const isCustomer = order.customerId === reqUser.id;
            const isVendor = order.vendorId === userVendorId;
            // order.riderId holds the RIDER record's ID ("r-..."), not the
            // user ID -- so look up which rider records this user owns.
            // Comparing against reqUser.id directly (as before) never
            // matched, which locked real riders out of their own jobs.
            const myRiderRows = await db.select({ id: riders.id, status: riders.status }).from(riders).where(eq(riders.userId, reqUser.id));
            const myRiderIds = myRiderRows.map((r: any) => r.id);
            const myApprovedRiderIds = myRiderRows.filter((r: any) => r.status === "approved").map((r: any) => r.id);
            const isAssignedRider = !!order.riderId && (myRiderIds.includes(order.riderId) || order.riderId === reqUser.id);
            // Claiming an unassigned job: only an APPROVED rider, only for
            // themselves, and only while nobody else has it. Previously any
            // logged-in user could put their own ID in riderId and take over
            // any order (and see the customer's name, phone and address).
            const isClaimingRider = !order.riderId && !!payload.riderId && myApprovedRiderIds.includes(payload.riderId);
            const isRider = isAssignedRider || isClaimingRider;

            // Someone else already took it: say so plainly.
            if (!isCustomer && !isVendor && !isAssignedRider && order.riderId && payload.riderId && myApprovedRiderIds.includes(payload.riderId)) {
              return res.status(409).json({ error: "Another rider has already taken this delivery.", jobTaken: true });
            }

            if (!isCustomer && !isVendor && !isRider) return res.status(403).json({ error: "Forbidden" });

            if (isClaimingRider && !isVendor) {
              const claimable = order.status === "ready" || (order.orderType === "receipt_pickup" && order.status === "pending");
              if (!claimable) {
                return res.status(409).json({ error: "This order isn't ready for pickup yet. It will appear again when the restaurant marks it ready.", notReady: true });
              }
              // Take the job atomically, so two riders tapping at the same
              // moment can't both get it.
              const taken = await db.update(orders)
                .set({ riderId: payload.riderId, riderName: payload.riderName })
                .where(and(eq(orders.id, order.id), isNull(orders.riderId)))
                .returning({ id: orders.id });
              if (taken.length === 0) {
                return res.status(409).json({ error: "Another rider has already taken this delivery.", jobTaken: true });
              }
            }

            // Riders can't close an order through this generic route any
            // more -- delivery must go through /api/orders/:id/confirm-delivery,
            // which checks the customer's delivery code and saves the proof.
            if (isRider && !isVendor && payload.status === "delivered" && order.status !== "delivered" && order.orderType !== "receipt_pickup") {
              return res.status(403).json({ error: "Enter the customer's delivery code to complete this delivery." });
            }
            
            // Field-level locks
            payload.customerId = order.customerId;
            payload.vendorId = order.vendorId;
            payload.totalAmount = order.totalAmount;
            payload.serviceFee = order.serviceFee;
            payload.deliveryFee = order.deliveryFee;
            payload.tax = order.tax;
            payload.items = undefined;
            // Only admins can mark a payout as released — preserve the
            // existing value for anyone else regardless of what they sent.
            payload.riderPayoutStatus = order.riderPayoutStatus;
            payload.vendorPayoutStatus = order.vendorPayoutStatus;
            
            if (isCustomer && !isVendor && !isRider) {
              if (payload.status !== "cancelled" || order.status !== "pending") {
                payload.status = order.status;
              }
              payload.riderId = order.riderId;
            } else if (isVendor && !isRider) {
              // Restaurants never assign riders. Their app sends its whole
              // saved copy of the order, and an out-of-date copy used to
              // wipe the rider who had just taken the job.
              payload.riderId = order.riderId;
              payload.riderName = order.riderName;
              // ...and can't move an order backwards once a rider has it
              // or it's finished (e.g. "ready" over "out for delivery").
              const rank: Record<string, number> = { pending: 0, awaiting_payment_verification: 0, accepted: 1, preparing: 2, ready: 3, out_for_delivery: 4, delivered: 5 };
              if (payload.status !== "cancelled" && (rank[order.status] ?? 0) > (rank[payload.status] ?? 0) && (rank[order.status] ?? 0) >= 4) {
                payload.status = order.status;
              }
            } else if (isRider && !isVendor) {
              // A rider can only ever set themselves as the rider -- never
              // reassign the job to someone else.
              if (isAssignedRider) {
                payload.riderId = order.riderId;
              }
            }
          } else {
            if (payload.customerId !== reqUser.id) return res.status(403).json({ error: "Forbidden" });
          }
        }

        // ONE RIDER PER JOB, for everyone (riders, admin+rider accounts,
        // manual assigning, Telegram): giving an order its first rider only
        // succeeds if it still has none at this exact moment.
        if (!isNew && !existingOrder[0].riderId && payload.riderId) {
          const lock = await db.update(orders)
            .set({ riderId: payload.riderId, riderName: payload.riderName })
            .where(and(eq(orders.id, payload.id), or(isNull(orders.riderId), eq(orders.riderId, payload.riderId))))
            .returning({ id: orders.id });
          if (lock.length === 0) {
            return res.status(409).json({ error: "Another rider has already taken this delivery.", jobTaken: true });
          }
        }

        if (!isNew && existingOrder[0].riderId && !payload.riderId) {
          // Nobody "un-assigns" a rider by leaving the field empty -- that
          // only happens when an app sends an out-of-date copy.
          payload.riderId = existingOrder[0].riderId;
          payload.riderName = existingOrder[0].riderName;
        }

        await db.insert(orders).values({
          id: payload.id,
          customerId: payload.customerId,
          customerName: payload.customerName,
          customerPhone: payload.customerPhone,
          vendorId: payload.vendorId,
          vendorName: payload.vendorName,
          riderId: payload.riderId,
          riderName: payload.riderName,
          status: payload.status,
          totalAmount: Math.round(payload.totalAmount),
          deliveryAddress: payload.deliveryAddress,
          paymentMethod: payload.paymentMethod,
          createdAt: payload.createdAt || new Date().toISOString(),
          serviceFee: payload.serviceFee,
          deliveryFee: payload.deliveryFee,
          tax: payload.tax,
          paymentReceiptUrl: payload.paymentReceiptUrl,
          verifiedBy: payload.verifiedBy,
          verifiedAt: payload.verifiedAt,
          rejectedBy: payload.rejectedBy,
          rejectedAt: payload.rejectedAt,
          rejectionReason: payload.rejectionReason,
          riderPayoutStatus: payload.riderPayoutStatus || "pending",
          vendorPayoutStatus: payload.vendorPayoutStatus || "pending",
        }).onConflictDoUpdate({
          target: orders.id,
          set: {
            status: payload.status,
            riderId: payload.riderId,
            riderName: payload.riderName,
            paymentReceiptUrl: payload.paymentReceiptUrl,
            verifiedBy: payload.verifiedBy,
            verifiedAt: payload.verifiedAt,
            rejectedBy: payload.rejectedBy,
            rejectedAt: payload.rejectedAt,
            rejectionReason: payload.rejectionReason,
            riderPayoutStatus: payload.riderPayoutStatus,
            vendorPayoutStatus: payload.vendorPayoutStatus,
          },
        });

        // DELIVERY CODE: created the moment the order is on its way. Only
        // the customer can see it (GET /api/orders/:id/delivery-code).
        const savedOrderType = isNew ? payload.orderType : existingOrder[0].orderType;
        if (payload.status === "out_for_delivery" && savedOrderType !== "receipt_pickup") {
          await ensureDeliveryCode(payload.id);
        }
        // Delivered through this route = an admin (or vendor) closing it
        // manually, e.g. the customer couldn't give the code. Record who.
        if (statusChanged && payload.status === "delivered") {
          await db.update(orders).set({
            deliveredAt: new Date().toISOString(),
            deliveryConfirmedBy: isAdmin ? `admin:${reqUser.id}` : `manual:${reqUser.id}`,
          }).where(eq(orders.id, payload.id));
          await db.delete(deliveryCodes).where(eq(deliveryCodes.orderId, payload.id));
        }

        if (statusChanged && payload.status === "cancelled") {
          await db.insert(auditLogs).values({
            id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            userId: reqUser?.id || "system",
            action: "ORDER_CANCELLED",
            resource: payload.id,
            details: JSON.stringify({
              previousStatus: oldStatus,
              vendorName: payload.vendorName,
              customerName: payload.customerName,
              rejectionReason: payload.rejectionReason || null,
            }),
            createdAt: new Date().toISOString(),
          });
        }

        // Payment rejection collects a reason but doesn't change the
        // order's status (it stays awaiting_payment_verification), so it
        // was never caught by the cancellation logging above. Detected
        // by a genuinely new rejection reason appearing that wasn't
        // there before, so this only logs once per actual rejection, not
        // on every later, unrelated update to an order that happened to
        // be rejected at some point.
        const previousRejectionReason = isNew ? null : existingOrder[0]?.rejectionReason;
        if (payload.rejectionReason && payload.rejectionReason !== previousRejectionReason) {
          await db.insert(auditLogs).values({
            id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            userId: reqUser?.id || "system",
            action: "PAYMENT_REJECTED",
            resource: payload.id,
            details: JSON.stringify({
              reason: payload.rejectionReason,
              vendorName: payload.vendorName,
              customerName: payload.customerName,
            }),
            createdAt: new Date().toISOString(),
          });
        }

        if (payload.items && Array.isArray(payload.items)) {
          for (const item of payload.items) {
            await db.insert(orderItems).values({
              id: item.id || `${payload.id}-${item.productId}`,
              orderId: payload.id,
              productId: item.productId,
              name: item.name,
              price: Math.round(item.price),
              quantity: item.quantity,
              selectedAddons: item.selectedAddons || null,
            }).onConflictDoUpdate({
              target: orderItems.id,
              set: {
                quantity: item.quantity,
                selectedAddons: item.selectedAddons || null,
              },
            });
          }
        }

        // Automated Order Email Notification Hook
        if (payload.customerId) {
          const customerRecords = await db.select().from(users).where(eq(users.id, payload.customerId)).limit(1);
          if (customerRecords.length > 0 && customerRecords[0].email) {
            const customerEmail = customerRecords[0].email;
            
            if (isNew) {
              const headerHtml = await getEmailHeaderHtml("🍲");
              sendEmailNotification(
                customerEmail,
                `Order Placed Successfully! #${payload.id.substring(0, 8)} 🍲`,
                `
                <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
                  <div style="text-align: center; margin-bottom: 24px;">
                    ${headerHtml}
                    <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">Order Placed Successfully!</h2>
                    <span style="font-size: 10px; color: #3b82f6; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">Awaiting Vendor Acceptance</span>
                  </div>
                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello <strong>${payload.customerName || "Customer"}</strong>,</p>
                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">Your order at <strong>${payload.vendorName}</strong> has been received and is currently being prepared for the kitchen.</p>
                  
                  <div style="background-color: #f8fafc; border: 1px solid #f1f5f9; padding: 16px; border-radius: 12px; margin: 24px 0;">
                    <span style="font-size: 11px; text-transform: uppercase; font-weight: bold; color: #64748b; display: block; margin-bottom: 8px;">Order Details</span>
                    <table style="width: 100%; border-collapse: collapse; font-size: 12px; color: #334155;">
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold; width: 120px;">Order ID:</td>
                        <td style="padding: 4px 0; font-family: monospace; color: #0f172a;">#${payload.id}</td>
                      </tr>
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Vendor:</td>
                        <td style="padding: 4px 0; font-weight: bold; color: #070329;">${payload.vendorName}</td>
                      </tr>
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Total Amount:</td>
                        <td style="padding: 4px 0; font-weight: bold; color: #10b981;">Γéª${payload.totalAmount.toLocaleString()}</td>
                      </tr>
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Delivery To:</td>
                        <td style="padding: 4px 0;">${payload.deliveryAddress}</td>
                      </tr>
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Payment Mode:</td>
                        <td style="padding: 4px 0; font-family: monospace;">${payload.paymentMethod}</td>
                      </tr>
                    </table>
                  </div>

                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">You can track the live preparation status and courier delivery tracking of your order directly from your Owode Food customer panel.</p>
                  
                  <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 24px 0;" />
                  <div style="text-align: center;">
                    <p style="font-size: 11px; color: #94a3b8; margin: 0;">Sent via Owode Food Core Platform Services</p>
                  </div>
                </div>
                `
              ).catch(err => console.error("Error sending order placement email:", err));

              // Vendor notification -- previously vendors only got an
              // in-app notification for a new order, nothing in their
              // inbox. Reuses the same email infrastructure and template
              // style already proven working for the customer email above.
              if (payload.vendorId) {
                const vendorRecord = await db.select().from(vendors).where(eq(vendors.id, payload.vendorId)).limit(1);
                if (vendorRecord.length > 0 && vendorRecord[0].userId) {
                  const vendorUserRecords = await db.select().from(users).where(eq(users.id, vendorRecord[0].userId)).limit(1);
                  if (vendorUserRecords.length > 0 && vendorUserRecords[0].email) {
                    const headerHtml = await getEmailHeaderHtml("🔔");
                    sendEmailNotification(
                      vendorUserRecords[0].email,
                      `New Order Received! #${payload.id.substring(0, 8)} 🔔`,
                      `
                      <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
                        <div style="text-align: center; margin-bottom: 24px;">
                          ${headerHtml}
                          <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">New Order Received!</h2>
                          <span style="font-size: 10px; color: #3b82f6; font-weight: bold; letter-spacing: 1px; text-transform: uppercase;">Action Required</span>
                        </div>
                        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello <strong>${payload.vendorName}</strong>,</p>
                        <p style="font-size: 14px; color: #374151; line-height: 1.6;">You have a new order waiting to be accepted and prepared.</p>

                        <div style="background-color: #f8fafc; border: 1px solid #f1f5f9; padding: 16px; border-radius: 12px; margin: 24px 0;">
                          <span style="font-size: 11px; text-transform: uppercase; font-weight: bold; color: #64748b; display: block; margin-bottom: 8px;">Order Details</span>
                          <table style="width: 100%; border-collapse: collapse; font-size: 12px; color: #334155;">
                            <tr>
                              <td style="padding: 4px 0; font-weight: bold; width: 120px;">Order ID:</td>
                              <td style="padding: 4px 0; font-family: monospace; color: #0f172a;">#${payload.id}</td>
                            </tr>
                            <tr>
                              <td style="padding: 4px 0; font-weight: bold;">Customer:</td>
                              <td style="padding: 4px 0; font-weight: bold; color: #070329;">${payload.customerName || "Customer"}</td>
                            </tr>
                            <tr>
                              <td style="padding: 4px 0; font-weight: bold;">Total Amount:</td>
                              <td style="padding: 4px 0; font-weight: bold; color: #10b981;">₦${payload.totalAmount.toLocaleString()}</td>
                            </tr>
                            <tr>
                              <td style="padding: 4px 0; font-weight: bold;">Delivery To:</td>
                              <td style="padding: 4px 0;">${payload.deliveryAddress}</td>
                            </tr>
                            <tr>
                              <td style="padding: 4px 0; font-weight: bold;">Payment Mode:</td>
                              <td style="padding: 4px 0; font-family: monospace;">${payload.paymentMethod}</td>
                            </tr>
                          </table>
                        </div>

                        <p style="font-size: 14px; color: #374151; line-height: 1.6;">Please log in to your Owode Food vendor panel to accept and begin preparing this order.</p>

                        <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 24px 0;" />
                        <div style="text-align: center;">
                          <p style="font-size: 11px; color: #94a3b8; margin: 0;">Sent via Owode Food Core Platform Services</p>
                        </div>
                      </div>
                      `
                    ).catch(err => console.error("Error sending vendor order notification email:", err));
                  }
                }
              }
            } else if (statusChanged) {
              const headerHtml = await getEmailHeaderHtml("⚡");
              sendEmailNotification(
                customerEmail,
                `Order #${payload.id.substring(0, 8)} Status Update: ${payload.status.toUpperCase()} ⚡`,
                `
                <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 12px rgba(0,0,0,0.03);">
                  <div style="text-align: center; margin-bottom: 24px;">
                    ${headerHtml}
                    <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800; letter-spacing: -0.5px;">Order Status Update!</h2>
                    <span style="font-size: 10px; color: #0ea5e9; font-weight: bold; letter-spacing: 1px; text-transform: uppercase; background-color: #f0f9ff; padding: 4px 12px; border-radius: 20px;">${payload.status}</span>
                  </div>
                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hello <strong>${payload.customerName || "Customer"}</strong>,</p>
                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">The status of your order at <strong>${payload.vendorName}</strong> has been updated.</p>
                  
                  <div style="background-color: #f8fafc; border: 1px solid #f1f5f9; padding: 16px; border-radius: 12px; margin: 24px 0;">
                    <span style="font-size: 11px; text-transform: uppercase; font-weight: bold; color: #64748b; display: block; margin-bottom: 8px;">Update Details</span>
                    <table style="width: 100%; border-collapse: collapse; font-size: 12px; color: #334155;">
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold; width: 120px;">Order ID:</td>
                        <td style="padding: 4px 0; font-family: monospace; color: #0f172a;">#${payload.id}</td>
                      </tr>
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Current Status:</td>
                        <td style="padding: 4px 0; font-weight: bold; color: #0ea5e9; text-transform: uppercase;">${payload.status}</td>
                      </tr>
                      ${payload.riderName ? `
                      <tr>
                        <td style="padding: 4px 0; font-weight: bold;">Courier Rider:</td>
                        <td style="padding: 4px 0; font-weight: bold; color: #3b82f6;">${payload.riderName}</td>
                      </tr>
                      ` : ""}
                    </table>
                  </div>

                  <p style="font-size: 14px; color: #374151; line-height: 1.6;">Your tracking feed will reflect this update immediately. Thank you for choosing Owode Food!</p>
                  
                  <hr style="border: none; border-top: 1px solid #f1f5f9; margin: 24px 0;" />
                  <div style="text-align: center;">
                    <p style="font-size: 11px; color: #94a3b8; margin: 0;">Sent via Owode Food Core Platform Services</p>
                  </div>
                </div>
                `
              ).catch(err => console.error("Error sending order status change email:", err));
            }
          }
        }

        // Alert riders when the food is READY for pickup and has no rider
        // (this used to fire as soon as the order was accepted).
        if (statusChanged && !payload.riderId && (payload.status === "ready" || (savedOrderType === "receipt_pickup" && payload.status === "pending"))) {
          // Riders' Telegram group: post it with a "Take job" button.
          const fresh = (await db.select().from(orders).where(eq(orders.id, payload.id)).limit(1))[0];
          if (fresh) postJobToRiders(fresh);
        }
        if (statusChanged && payload.status === "ready" && !payload.riderId) {
          io.to("riders").emit("new_delivery_job", { orderId: payload.id, vendorName: payload.vendorName });
          
          try {
            const activeRiders = await db.select().from(riders).where(and(eq(riders.isAvailable, true), eq(riders.status, "approved")));
            const riderUserIds = activeRiders.map((r: any) => r.userId).filter(Boolean);
            sendPushToUsers(riderUserIds, {
              title: "New delivery job 🛵",
              body: `Order #${payload.id.substring(0, 8)} from ${payload.vendorName} is waiting for a rider.`,
              url: "/rider/dashboard",
              tag: `job-${payload.id}`,
              urgent: true,
            });
          } catch(e) { console.error("Rider push failed", e); }
        }

        // Rider assigned (by admin, or a rider claiming the job): tell the
        // rider -- important when an admin assigns it and the rider's app
        // is closed.
        const previousRiderId = isNew ? null : existingOrder[0].riderId;
        if (payload.riderId && payload.riderId !== previousRiderId) {
          const rUser = await riderUserId(payload.riderId);
          if (rUser && rUser !== reqUser?.id) {
            sendPushToUsers([rUser], {
              title: "You have a delivery 📦",
              body: `Pick up order #${payload.id.substring(0, 8)} at ${payload.vendorName}.`,
              url: "/rider/deliveries",
              tag: `assigned-${payload.id}`,
              urgent: true,
            });
          }
        }

        // Customer: rider on the way -- includes a reminder that they'll
        // need their delivery code.
        if (statusChanged && payload.status === "out_for_delivery" && savedOrderType !== "receipt_pickup") {
          sendPushToUsers([existingOrder[0]?.customerId || payload.customerId], {
            title: "Your food is on the way 🛵",
            body: `${payload.riderName || "Your rider"} is heading to you. Open the app to see your delivery code -- only give it to the rider when you receive your order.`,
            url: "/orders",
            tag: `order-${payload.id}`,
          });
        }

        // Log a payout release whenever an admin actually transitions a
        // payout from pending to paid, so there's a real audit trail to
        // filter/report against later (who released it, when, how much).
        if (isAdmin && !isNew) {
          const prevOrder = existingOrder[0];
          if (payload.riderPayoutStatus === "paid" && prevOrder.riderPayoutStatus !== "paid" && payload.riderId) {
            await db.insert(payoutLogs).values({
              id: "pl-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
              orderId: payload.id,
              recipientType: "rider",
              recipientId: payload.riderId,
              amount: Math.round(prevOrder.deliveryFee || 0),
              releasedBy: reqUser.id,
              releasedAt: new Date().toISOString(),
              paymentMethod: "manual_admin_release",
              status: "released",
            });
          }
          if (payload.vendorPayoutStatus === "paid" && prevOrder.vendorPayoutStatus !== "paid" && payload.vendorId) {
            // Items subtotal is what belongs to the vendor before commission
            // (excludes platform service fee, delivery fee owed to the rider,
            // and tax, none of which are the vendor's revenue).
            const itemsSubtotal = (prevOrder.totalAmount || 0) - (prevOrder.serviceFee || 0) - (prevOrder.deliveryFee || 0) - (prevOrder.tax || 0);

            // Apply the vendor's own configured commission rate — the same
            // flat/percentage pattern already used for rider payouts.
            const vendorForPayout = await db.select().from(vendors).where(eq(vendors.id, payload.vendorId)).limit(1);
            const commissionType = vendorForPayout[0]?.commissionType || "percentage";
            const commissionValue = vendorForPayout[0]?.commissionValue ?? 15;
            const vendorAmount = Math.round(
              commissionType === "flat"
                ? Math.max(0, itemsSubtotal - commissionValue)
                : Math.max(0, itemsSubtotal - (itemsSubtotal * commissionValue) / 100)
            );

            await db.insert(payoutLogs).values({
              id: "pl-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
              orderId: payload.id,
              recipientType: "vendor",
              recipientId: payload.vendorId,
              amount: vendorAmount,
              releasedBy: reqUser.id,
              releasedAt: new Date().toISOString(),
              paymentMethod: "manual_admin_release",
              status: "released",
            });
          }
        }

        // Return exactly what was confirmed/saved, so the client syncs its
        // local state to server truth instead of trusting its own optimistic copy.
        const savedOrderRows = await db.select().from(orders).where(eq(orders.id, payload.id)).limit(1);
        const savedOrderItems = await db.select().from(orderItems).where(eq(orderItems.orderId, payload.id));
        if (savedOrderRows.length > 0) {
          responseExtra.order = { ...savedOrderRows[0], items: savedOrderItems };
        }

        break;
      }

      case "RIDERS_BULK":
        for (const r of payload) {
          // Never create a second profile for someone who already has one.
          r.id = (await existingRiderIdFor(r.userId, r.id)).id;
          await db.insert(riders).values({
            id: r.id,
            userId: r.userId,
            name: r.name,
            phone: r.phone,
            vehicleType: r.vehicleType,
            status: r.status,
            isAvailable: r.isAvailable,
            createdAt: r.createdAt,
          }).onConflictDoUpdate({
            target: riders.id,
            set: {
              name: r.name,
              phone: r.phone,
              vehicleType: r.vehicleType,
              status: r.status,
              isAvailable: r.isAvailable,
            },
          });
        }
        break;

      case "RIDER_UPSERT": {
        // Same pattern as VENDOR_UPSERT -- an employee with manage_riders
        // bypasses the ownership check the same way admin does.
        const isRiderManager = isAdmin || (await hasPermission(reqUser, "manage_riders"));
        if (!isRiderManager && payload.userId !== reqUser.id) {
          return res.status(403).json({ error: "Forbidden: You do not own this account." });
        }
        // One profile per account: reuse the one this person already has.
        const resolved = await existingRiderIdFor(payload.userId, payload.id);
        if (resolved.existing) {
          if (resolved.existing.userId !== payload.userId && !isRiderManager) return res.status(403).json({ error: "Forbidden" });
          const isNewApplication = resolved.existing.id !== payload.id;
          payload.id = resolved.existing.id;
          payload.userId = resolved.existing.userId;
          if (!isRiderManager) {
            if (isNewApplication && resolved.existing.status !== "rejected") {
              // Applying again while already pending/approved: no duplicate.
              return res.status(409).json({
                error: resolved.existing.status === "approved"
                  ? "You already have an approved rider account."
                  : "Your rider application is already waiting for approval.",
                rider: resolved.existing,
              });
            }
            // Re-applying after a rejection reuses the same profile.
            payload.status = isNewApplication ? "pending" : resolved.existing.status;
          }
        } else if (!isRiderManager) {
          payload.status = "pending";
        }
        await db.insert(riders).values({
          id: payload.id,
          userId: payload.userId,
          name: payload.name,
          phone: payload.phone,
          vehicleType: payload.vehicleType,
          status: payload.status,
          isAvailable: payload.isAvailable,
          createdAt: payload.createdAt || new Date().toISOString(),
        }).onConflictDoUpdate({
          target: riders.id,
          set: {
            name: payload.name,
            phone: payload.phone,
            vehicleType: payload.vehicleType,
            status: payload.status,
            isAvailable: payload.isAvailable,
          },
        });

        // Return exactly what was confirmed/saved, so the client syncs its
        // local state to server truth instead of trusting its own optimistic copy.
        const savedRiderRows = await db.select().from(riders).where(eq(riders.id, payload.id)).limit(1);
        if (savedRiderRows.length > 0) {
          responseExtra.rider = savedRiderRows[0];
        }
      } break;

      case "PAYMENT_GATEWAYS_BULK":
        for (const pg of payload) {
          await db.insert(paymentGateways).values({
            id: pg.id,
            name: pg.name,
            desc: pg.desc,
            isEnabled: pg.isEnabled,
            apiKey: pg.apiKey,
            secretKey: pg.secretKey,
            contractCode: pg.contractCode,
            bankName: pg.bankName,
            accountNumber: pg.accountNumber,
            accountName: pg.accountName,
            isActive: pg.isActive,
          }).onConflictDoUpdate({
            target: paymentGateways.id,
            set: {
              name: pg.name,
              desc: pg.desc,
              isEnabled: pg.isEnabled,
              apiKey: pg.apiKey,
              secretKey: pg.secretKey,
              contractCode: pg.contractCode,
              bankName: pg.bankName,
              accountNumber: pg.accountNumber,
              accountName: pg.accountName,
              isActive: pg.isActive,
            },
          });
        }
        break;

      case "USER_SAVED_ADDRESSES_BULK":
        // Used to accept any user's addresses from anyone logged in. Now a
        // non-admin can only save their OWN addresses, and can't touch a
        // row that belongs to someone else.
        for (const sa of Array.isArray(payload) ? payload : []) {
          if (!isAdmin && sa.userId !== reqUser.id) continue;
          if (!isAdmin) {
            const owner = await db.select({ userId: userSavedAddresses.userId }).from(userSavedAddresses).where(eq(userSavedAddresses.id, sa.id)).limit(1);
            if (owner.length > 0 && owner[0].userId !== reqUser.id) continue;
          }
          const hasPin = validCoord(sa.latitude, sa.longitude);
          await db.insert(userSavedAddresses).values({
            id: sa.id,
            userId: sa.userId,
            streetAddress: sa.streetAddress,
            district: sa.district,
            landmarkNote: sa.landmarkNote,
            latitude: hasPin ? sa.latitude : null,
            longitude: hasPin ? sa.longitude : null,
          }).onConflictDoUpdate({
            target: userSavedAddresses.id,
            set: {
              streetAddress: sa.streetAddress,
              district: sa.district,
              landmarkNote: sa.landmarkNote,
              ...(sa.latitude !== undefined ? { latitude: hasPin ? sa.latitude : null, longitude: hasPin ? sa.longitude : null } : {}),
            },
          });
        }
        break;

      case "USER_SAVED_ADDRESS_UPSERT": {
        if (!isAdmin && payload.userId !== reqUser.id) {
          return res.status(403).json({ error: "Forbidden: Cannot alter another user's saved address" });
        }
        const existingAddress = await db.select().from(userSavedAddresses).where(eq(userSavedAddresses.id, payload.id)).limit(1);
        if (!isAdmin && existingAddress.length > 0 && existingAddress[0].userId !== reqUser.id) {
          return res.status(403).json({ error: "Forbidden: Cannot alter another user's saved address" });
        }
        const addrHasPin = validCoord(payload.latitude, payload.longitude);
        await db.insert(userSavedAddresses).values({
          id: payload.id,
          userId: payload.userId,
          streetAddress: payload.streetAddress,
          district: payload.district,
          landmarkNote: payload.landmarkNote,
          latitude: addrHasPin ? payload.latitude : null,
          longitude: addrHasPin ? payload.longitude : null,
        }).onConflictDoUpdate({
          target: userSavedAddresses.id,
          set: {
            streetAddress: payload.streetAddress,
            district: payload.district,
            landmarkNote: payload.landmarkNote,
            ...(payload.latitude !== undefined ? { latitude: addrHasPin ? payload.latitude : null, longitude: addrHasPin ? payload.longitude : null } : {}),
          },
        });
      }
      break;

      case "USER_SAVED_ADDRESS_DELETE": {
        if (!isAdmin) {
          const existingAddress = await db.select().from(userSavedAddresses).where(eq(userSavedAddresses.id, payload.id)).limit(1);
          if (existingAddress.length > 0 && existingAddress[0].userId !== reqUser.id) {
            return res.status(403).json({ error: "Forbidden: Cannot delete another user's saved address" });
          }
        }
        await db.delete(userSavedAddresses).where(eq(userSavedAddresses.id, payload.id));
      }
        break;

      case "EXTREME_LOCATION_TIERS_BULK":
        for (const tier of payload) {
          await db.insert(extremeLocationTiers).values(tier).onConflictDoUpdate({
            target: extremeLocationTiers.id,
            set: {
              name: tier.name,
              surcharge: Math.round(tier.surcharge),
            },
          });
        }
        break;

      case "EXTREME_LOCATIONS_BULK":
        await db.delete(extremeLocations);
        for (const el of payload) {
          await db.insert(extremeLocations).values({
            id: el.id,
            name: el.name,
            tierId: el.tierId,
          }).onConflictDoUpdate({
            target: extremeLocations.id,
            set: {
              name: el.name,
              tierId: el.tierId,
            },
          });
        }
        break;

      case "EXTREME_LOCATION_UPSERT":
        await db.insert(extremeLocations).values({
          id: payload.id,
          name: payload.name,
          tierId: payload.tierId,
        }).onConflictDoUpdate({
          target: extremeLocations.id,
          set: {
            name: payload.name,
            tierId: payload.tierId,
          },
        });
        break;

      case "EXTREME_LOCATION_DELETE":
        await db.delete(extremeLocations).where(eq(extremeLocations.id, payload.id));
        break;

      case "VENDOR_CREATE": {
        // Mirrors EMPLOYEE_CREATE exactly -- lets an admin create a fully
        // working vendor account directly, in one step. Skips the normal
        // self-registration path entirely (no email OTP at signup), since
        // an admin creating the account directly is already vouching for
        // it the same way a real registration's OTP would have. The
        // vendor still goes through the one-time, per-device login
        // verification like every other account -- that's a separate,
        // ongoing security check, not a registration step, and applies
        // uniformly regardless of how the account was created.
        const { businessName: vBusinessName, ownerName: vOwnerName, cuisine: vCuisine, email: vEmail, phone: vPhone, address: vAddress } = payload;

        if (!vBusinessName?.trim() || !vOwnerName?.trim() || !vEmail?.trim() || !vPhone?.trim()) {
          return res.status(400).json({ error: "Business name, owner name, email, and phone are all required." });
        }
        const cleanVendorEmail = vEmail.trim().toLowerCase();

        const existingVendorUser = await db.select().from(users).where(sql`lower(${users.email}) = ${cleanVendorEmail}`).limit(1);
        if (existingVendorUser.length > 0) {
          return res.status(400).json({ error: "An account with this email already exists on the platform." });
        }

        const newVendorUserId = "u-" + Math.floor(10000 + Math.random() * 90000);
        const newVendorId = "v-" + Math.floor(10000 + Math.random() * 90000);
        const createdAt = new Date().toISOString();
        const rawVendorPin = String(Math.floor(1000 + Math.random() * 9000));
        const hashedVendorPin = await bcrypt.hash(rawVendorPin, 10);

        await db.insert(users).values({
          id: newVendorUserId,
          email: cleanVendorEmail,
          name: vOwnerName.trim(),
          phone: vPhone.trim(),
          pin: hashedVendorPin,
          role: "vendor",
          roles: ["customer", "vendor"],
          createdAt,
        });

        // Approved immediately, unlike the self-application path (which
        // correctly starts "pending" for admin review) -- there's nothing
        // to review here, since admin is creating it directly.
        await db.insert(vendors).values({
          id: newVendorId,
          userId: newVendorUserId,
          name: vBusinessName.trim(),
          description: `Freshly prepared ${vCuisine || "delicious"} food.`,
          cuisine: vCuisine || "Continental",
          image: "/images/hero.jpg",
          rating: 5.0,
          address: vAddress?.trim() || "Address not yet set",
          status: "approved",
          createdAt,
        });

        const vendorHeaderHtml = await getEmailHeaderHtml("🏪");
        const vendorEmailResult = await sendEmailNotification(
          cleanVendorEmail,
          "Welcome to Owode Food — Your Vendor Account is Ready",
          `
          <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 24px;">
              ${vendorHeaderHtml}
              <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800;">Welcome, ${vOwnerName.trim()}!</h2>
            </div>
            <p style="font-size: 14px; color: #374151; line-height: 1.6;">Your vendor account for <strong>${vBusinessName.trim()}</strong> on Owode Food has been created and is already live. Here's how to log in:</p>
            <div style="background-color: #f8fafc; border-radius: 12px; padding: 16px; margin: 20px 0;">
              <p style="font-size: 12px; color: #64748b; margin: 0 0 4px 0;">Login Email</p>
              <p style="font-size: 15px; color: #070329; font-weight: 700; margin: 0 0 16px 0;">${cleanVendorEmail}</p>
              <p style="font-size: 12px; color: #64748b; margin: 0 0 4px 0;">Your PIN</p>
              <span style="display: inline-block; background-color: #f1f5f9; color: #070329; font-size: 26px; font-weight: 800; padding: 10px 24px; border-radius: 10px; letter-spacing: 6px; font-family: monospace;">${rawVendorPin}</span>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.6;">Please keep this PIN private, and visit Settings once you've logged in to complete your store's address, hours, and menu.</p>
          </div>
          `
        );

        responseExtra.vendor = { id: newVendorId, userId: newVendorUserId, name: vBusinessName.trim(), cuisine: vCuisine || "Continental", status: "approved", createdAt };
        responseExtra.emailSent = vendorEmailResult.success;
        if (!vendorEmailResult.success) responseExtra.pinFallback = rawVendorPin;
        break;
      }

      case "EMPLOYEE_CREATE": {
        // Dedicated action for creating one new staff member, replacing the
        // old pattern of the frontend doing this via two separate,
        // un-checked syncSave calls (EMPLOYEES_BULK + USER_UPSERT) with no
        // way to know if either actually succeeded, and no login credential
        // ever generated for the new hire. This does everything atomically:
        // validates, creates both the employee and user records with a
        // real bcrypt-hashed PIN, emails it to them, and returns a real
        // success/failure the frontend can actually act on.
        const { name: empName, email: empEmail, phone: empPhone, department: empDepartment, permissions: empPerms } = payload;

        if (!empName?.trim() || !empEmail?.trim() || !empPhone?.trim()) {
          return res.status(400).json({ error: "Name, email, and phone are all required." });
        }
        const cleanEmail = empEmail.trim().toLowerCase();

        const existingEmp = await db.select().from(employees).where(sql`lower(${employees.email}) = ${cleanEmail}`).limit(1);
        if (existingEmp.length > 0) {
          return res.status(400).json({ error: "An employee with this email already exists." });
        }
        const existingUser = await db.select().from(users).where(sql`lower(${users.email}) = ${cleanEmail}`).limit(1);
        if (existingUser.length > 0) {
          return res.status(400).json({ error: "An account with this email already exists on the platform." });
        }

        const newEmpId = "emp-" + Math.floor(100 + Math.random() * 900);
        const createdAt = new Date().toISOString();
        // A real, random 4-digit PIN -- not a placeholder, not left blank.
        // Matches the app-wide PIN length (the login screen's PIN entry
        // is hard-coded to exactly 4 digits everywhere else); an earlier
        // version of this generated 6 digits, which couldn't even be
        // typed into that 4-digit input at all. Hashed the same way every
        // other password/PIN in this system is, never stored or logged in
        // plain text anywhere past this point.
        const rawPin = String(Math.floor(1000 + Math.random() * 9000));
        const hashedPin = await bcrypt.hash(rawPin, 10);

        await db.insert(employees).values({
          id: newEmpId,
          name: empName.trim(),
          email: cleanEmail,
          phone: empPhone.trim(),
          department: empDepartment || "support",
          status: "active",
          permissions: empPerms || [],
          createdAt,
        });

        await db.insert(users).values({
          id: newEmpId,
          email: cleanEmail,
          name: empName.trim(),
          phone: empPhone.trim(),
          pin: hashedPin,
          role: "employee",
          roles: ["customer", "employee"],
          createdAt,
        });

        const headerHtml = await getEmailHeaderHtml("👋");
        const emailResult = await sendEmailNotification(
          cleanEmail,
          "Welcome to Owode Food — Your Staff Account is Ready",
          `
          <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 40px auto; padding: 30px; border: 1px solid #e5e7eb; border-radius: 16px; background-color: #ffffff;">
            <div style="text-align: center; margin-bottom: 24px;">
              ${headerHtml}
              <h2 style="color: #070329; margin: 10px 0 0 0; font-size: 22px; font-weight: 800;">Welcome to the Team</h2>
            </div>
            <p style="font-size: 14px; color: #374151; line-height: 1.6;">Hi ${empName.trim()},</p>
            <p style="font-size: 14px; color: #374151; line-height: 1.6;">Your staff account on Owode Food has been created. Here's how to log in:</p>
            <div style="background-color: #f8fafc; border-radius: 12px; padding: 16px; margin: 20px 0;">
              <p style="font-size: 12px; color: #64748b; margin: 0 0 4px 0;">Login Email</p>
              <p style="font-size: 15px; color: #070329; font-weight: 700; margin: 0 0 16px 0;">${cleanEmail}</p>
              <p style="font-size: 12px; color: #64748b; margin: 0 0 4px 0;">Your PIN</p>
              <span style="display: inline-block; background-color: #f1f5f9; color: #070329; font-size: 26px; font-weight: 800; padding: 10px 24px; border-radius: 10px; letter-spacing: 6px; font-family: monospace;">${rawPin}</span>
            </div>
            <p style="font-size: 12px; color: #64748b; line-height: 1.6;">Please keep this PIN private, and change it once you've logged in if that option is available to you.</p>
          </div>
          `
        );

        responseExtra.employee = { id: newEmpId, name: empName.trim(), email: cleanEmail, phone: empPhone.trim(), department: empDepartment || "support", status: "active", permissions: empPerms || [], createdAt };
        responseExtra.emailSent = emailResult.success;
        // Only ever returned to the admin who just created this account,
        // and only when the email genuinely failed to send -- a fallback
        // so the credential isn't silently lost, not a routine response.
        if (!emailResult.success) responseExtra.pinFallback = rawPin;
        break;
      }

      case "EMPLOYEES_BULK":
        for (const emp of payload) {
          await db.insert(employees).values({
            id: emp.id,
            name: emp.name,
            email: emp.email,
            phone: emp.phone,
            department: emp.department,
            status: emp.status,
            permissions: emp.permissions,
            createdAt: emp.createdAt,
          }).onConflictDoUpdate({
            target: employees.id,
            set: {
              name: emp.name,
              email: emp.email,
              phone: emp.phone,
              department: emp.department,
              status: emp.status,
              permissions: emp.permissions,
            },
          });
        }
        break;

      case "SYSTEM_SETTINGS_BULK":
        for (const setting of payload) {
          if (!setting.key || setting.value === undefined || setting.value === null) continue;
          const resolvedValue = await resolveSettingImageUpload(setting.key, String(setting.value));
          await db.insert(systemSettings).values({
            key: setting.key,
            value: resolvedValue,
          }).onConflictDoUpdate({
            target: systemSettings.key,
            set: { value: resolvedValue },
          });
        }
        break;

      case "EMPLOYEE_UPSERT":
        await db.insert(employees).values({
          id: payload.id,
          name: payload.name,
          email: payload.email,
          phone: payload.phone,
          department: payload.department,
          status: payload.status,
          permissions: payload.permissions,
          createdAt: payload.createdAt || new Date().toISOString(),
        }).onConflictDoUpdate({
          target: employees.id,
          set: {
            name: payload.name,
            email: payload.email,
            phone: payload.phone,
            department: payload.department,
            status: payload.status,
            permissions: payload.permissions,
          },
        });
        break;

      case "EMPLOYEE_DELETE":
        await db.delete(employees).where(eq(employees.id, payload.id));
        break;

      case "USER_DELETE": {
        if (!isAdmin) {
          return res.status(403).json({ error: "Forbidden: Only admins can delete user accounts." });
        }

        const customerOrderCount = await db.select({ value: count() }).from(orders).where(eq(orders.customerId, payload.id));
        if (Number(customerOrderCount[0]?.value || 0) > 0) {
          return res.status(400).json({ error: "This user has order history and cannot be permanently deleted, since that would break existing order records. Suspend their account instead if you need to restrict them." });
        }

        // A vendor/rider profile still references this user's ID
        // regardless of its status -- suspending it changes the status
        // column, not the userId foreign key, so it was never actually
        // going to satisfy this constraint. Block clearly here instead,
        // the same way order history is blocked above, rather than
        // attempting an update that doesn't address the real issue.
        const ownedVendor = await db.select().from(vendors).where(eq(vendors.userId, payload.id)).limit(1);
        if (ownedVendor.length > 0) {
          return res.status(400).json({ error: "This user owns a vendor profile and cannot be permanently deleted, since that would break existing vendor and order records. Suspend their vendor access instead to restrict them." });
        }
        const ownedRider = await db.select().from(riders).where(eq(riders.userId, payload.id)).limit(1);
        if (ownedRider.length > 0) {
          return res.status(400).json({ error: "This user owns a rider profile and cannot be permanently deleted, since that would break existing rider and delivery records. Suspend their rider access instead to restrict them." });
        }

        await db.delete(addresses).where(eq(addresses.userId, payload.id));
        await db.delete(userSavedAddresses).where(eq(userSavedAddresses.userId, payload.id));
        await db.delete(walletTransactions).where(eq(walletTransactions.userId, payload.id));
        await db.delete(reviews).where(eq(reviews.customerId, payload.id));

        await db.delete(users).where(eq(users.id, payload.id));
        break;
      }

      case "USER_SUSPEND": {
        if (!isAdmin) {
          return res.status(403).json({ error: "Forbidden: Only admins can suspend user accounts." });
        }
        const reason = String(payload.reason || "").trim();
        if (!reason) {
          return res.status(400).json({ error: "A reason is required to suspend an account." });
        }
        await db.update(users).set({ isSuspended: true, suspendedReason: reason }).where(eq(users.id, payload.id));
        responseExtra.user = { id: payload.id, isSuspended: true, suspendedReason: reason };

        await db.insert(auditLogs).values({
          id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          userId: reqUser.id,
          action: "USER_SUSPENDED",
          resource: payload.id,
          details: JSON.stringify({ reason }),
          createdAt: new Date().toISOString(),
        });
        break;
      }

      case "USER_REINSTATE": {
        if (!isAdmin) {
          return res.status(403).json({ error: "Forbidden: Only admins can reinstate user accounts." });
        }
        await db.update(users).set({ isSuspended: false, suspendedReason: null }).where(eq(users.id, payload.id));
        responseExtra.user = { id: payload.id, isSuspended: false, suspendedReason: null };

        await db.insert(auditLogs).values({
          id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          userId: reqUser.id,
          action: "USER_REINSTATED",
          resource: payload.id,
          details: null,
          createdAt: new Date().toISOString(),
        });
        break;
      }

      case "SYSTEM_SETTING_UPSERT": {
        const resolvedValue = await resolveSettingImageUpload(payload.key, String(payload.value));
        await db.insert(systemSettings).values({
          key: payload.key,
          value: resolvedValue,
        }).onConflictDoUpdate({
          target: systemSettings.key,
          set: {
            value: resolvedValue,
          },
        });
        break;
      }

      case "REVIEWS_BULK":
        for (const r of payload) {
          await db.insert(reviews).values({
            id: r.id,
            vendorId: r.vendorId,
            customerId: r.customerId,
            author: r.author,
            rating: Number(r.rating),
            comment: r.comment,
            createdAt: r.createdAt,
          }).onConflictDoUpdate({
            target: reviews.id,
            set: {
              vendorId: r.vendorId,
              customerId: r.customerId,
              author: r.author,
              rating: Number(r.rating),
              comment: r.comment,
              createdAt: r.createdAt,
            },
          });
        }
        break;

      case "NOTIFICATION_CREATE": {
        // Any authenticated user can create a notification for another user
        // (e.g. a customer notifying a vendor of a new order, an applicant
        // notifying admins of a new application) — this mirrors how
        // notifications are already used throughout the app. Requiring at
        // least authentication (not fully anonymous) keeps this from being
        // a wide-open spam vector while not over-restricting a genuinely
        // low-stakes, non-financial write.
        if (!reqUser) {
          return res.status(401).json({ error: "Unauthorized: Please log in." });
        }
        // Platform-wide announcements are a staff-only broadcast.
        if (payload.userId === "all" && !isAdmin && !(await isActiveEmployee(reqUser))) {
          return res.status(403).json({ error: "Only admins can send announcements to everyone." });
        }
        await db.insert(appNotifications).values({
          id: payload.id,
          userId: payload.userId,
          title: payload.title,
          message: payload.message,
          type: payload.type,
          read: false,
          createdAt: payload.createdAt || new Date().toISOString(),
          relatedId: payload.relatedId,
        });
      } break;

      case "REVIEW_UPSERT": {
        if (!isAdmin) {
          if (payload.customerId !== reqUser.id) return res.status(403).json({ error: "Forbidden: Cannot write a review on behalf of another user." });
          const existingReview = await db.select().from(reviews).where(eq(reviews.id, payload.id)).limit(1);
          if (existingReview.length > 0 && existingReview[0].customerId !== reqUser.id) {
            return res.status(403).json({ error: "Forbidden: Cannot edit another user's review." });
          }
        }
        await db.insert(reviews).values({
          id: payload.id,
          vendorId: payload.vendorId,
          customerId: payload.customerId,
          author: payload.author,
          rating: Number(payload.rating),
          comment: payload.comment,
          createdAt: payload.createdAt || new Date().toISOString(),
        }).onConflictDoUpdate({
          target: reviews.id,
          set: {
            vendorId: payload.vendorId,
            customerId: payload.customerId,
            author: payload.author,
            rating: Number(payload.rating),
            comment: payload.comment,
            createdAt: payload.createdAt || new Date().toISOString(),
          },
        });

        // Recalculate and persist the vendor's average rating here, server-side.
        // (Previously the client tried to do this itself via a separate
        // VENDOR_UPSERT call, but that call requires the vendor's own userId
        // and was silently rejected with 403 for every real customer review —
        // the rating never actually made it into the database.)
        const allVendorReviews = await db.select().from(reviews).where(eq(reviews.vendorId, payload.vendorId));
        if (allVendorReviews.length > 0) {
          const avgRating = Number(
            (allVendorReviews.reduce((sum, r) => sum + Number(r.rating), 0) / allVendorReviews.length).toFixed(1)
          );
          await db.update(vendors).set({ rating: avgRating }).where(eq(vendors.id, payload.vendorId));
          responseExtra.vendorRating = avgRating;
        }
      }
      break;

      default:
        return res.status(400).json({ error: `Unknown synchronization type: ${type}` });
    }
    // Changes that affect what EVERYONE browsing the storefront sees —
    // these still need a genuine global broadcast, guests included.
    const publicConfigModifiers = [
      "SYSTEM_SETTING_UPSERT",
      "SYSTEM_SETTINGS_BULK",
      "VENDORS_BULK",
      "PRODUCTS_BULK",
      "PRODUCTS_UPSERT",
      "EXTREME_LOCATIONS_BULK",
      "EXTREME_LOCATION_TIERS_BULK",
      // Single-item vendor/product edits are also public-facing: a store's
      // open/closed status or a product's availability needs to reach
      // anyone currently browsing, not just the vendor who made the change.
      "VENDOR_UPSERT",
      "PRODUCT_UPSERT",
      "PRODUCT_DELETE",
    ];

    if (publicConfigModifiers.includes(type)) {
      const newVersion = Date.now().toString();
      await db.insert(systemSettings).values({
        key: "configurationVersion",
        value: newVersion,
      }).onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: newVersion },
      });
      // Prefer the server-confirmed record over the raw client payload --
      // the payload is exactly what the client submitted, which may be
      // missing fields the server itself computed (like a recalculated
      // rating). Falls back to payload for types with no confirmed
      // record captured above.
      const confirmedData = responseExtra.order || responseExtra.vendor || responseExtra.product || responseExtra.user || responseExtra.rider || payload;
      io.emit("sync_update", { type, payload: confirmedData, version: newVersion });
    } else {
      // Everything else here is personal/operational data — a single
      // user's own profile edit, one order, one rider's status — and has
      // no reason to be pushed to every unrelated connected browser.
      // Route it only to the specific people it actually concerns, plus
      // admins (who monitor everything). Anyone not directly targeted
      // still sees the change within ~15s via the regular lightweight
      // version-check poll, so nothing is silently missed — it's just
      // not instantly pushed to strangers it has nothing to do with.
      const confirmedData = responseExtra.order || responseExtra.vendor || responseExtra.product || responseExtra.user || responseExtra.rider || payload;
      const notifyRooms = new Set<string>(["admin"]);
      if (payload?.id) notifyRooms.add(payload.id);
      if (payload?.customerId) notifyRooms.add(payload.customerId);
      if (payload?.vendorId) notifyRooms.add(payload.vendorId);
      if (payload?.riderId) notifyRooms.add(payload.riderId);
      if (payload?.userId) notifyRooms.add(payload.userId);

      if (type === "NOTIFICATION_CREATE" && payload?.userId === "all") {
        // Announcement to everyone: there is no "all" room, so broadcast.
        io.emit("sync_update", { type, payload: confirmedData });
      } else {
        for (const room of notifyRooms) {
          io.to(room).emit("sync_update", { type, payload: confirmedData });
        }
      }

      // Rider job board: every approved rider sees open jobs appear (and
      // disappear once someone claims one) instantly. Customer phone is
      // stripped -- riders only get it once the job is theirs. The
      // assigned rider is excluded here because they already received the
      // full record through their own room above.
      // A rider approved while their app is open joins the live job board
      // right away (rooms were only worked out when the socket connected).
      if (type === "RIDER_UPSERT" && confirmedData?.status === "approved" && confirmedData?.userId) {
        io.in(confirmedData.userId).socketsJoin(["riders", confirmedData.id]);
      }

      if (type === "ORDER_UPSERT" && confirmedData?.id) {
        const isOpenJob = !confirmedData.riderId && (confirmedData.status === "ready"
          || (confirmedData.orderType === "receipt_pickup" && confirmedData.status === "pending"));
        if (isOpenJob) {
          const keepFullOpen = [confirmedData.vendorId, confirmedData.customerId, "admin"].filter(Boolean) as string[];
          io.to("riders").except(keepFullOpen).emit("sync_update", { type, payload: { ...confirmedData, customerPhone: "" } });
        } else if (confirmedData.riderId || !["ready", "pending"].includes(confirmedData.status)) {
          // Riders' Telegram group: mark the post "Taken by …" / "Cancelled".
          closeJobPost(confirmedData);
          // Taken or cancelled: other riders only need to know it's gone
          // from the board -- not the customer's name or address.
          const gone = {
            id: confirmedData.id, status: confirmedData.status, riderId: confirmedData.riderId || null,
            orderType: confirmedData.orderType, vendorId: confirmedData.vendorId, vendorName: confirmedData.vendorName,
            createdAt: confirmedData.createdAt, customerId: "", customerName: "", customerPhone: "", deliveryAddress: "",
            totalAmount: 0, deliveryFee: 0, items: [],
          };
          // Skip anyone who legitimately has the full record (assigned
          // rider, the vendor, the customer, admins) so the stub never
          // overwrites their copy.
          const keepFull = [confirmedData.riderId, confirmedData.vendorId, confirmedData.customerId, "admin"].filter(Boolean) as string[];
          io.to("riders").except(keepFull).emit("sync_update", { type, payload: gone });
        }
      }
    }

    // Bump a general-purpose "has anything changed" version on every write,
    // regardless of type. The client polls this single lightweight value
    // instead of re-downloading the entire dataset every 15 seconds.
    const bumpedDataVersion = Date.now().toString();
    await db.insert(systemSettings).values({
      key: "dataVersion",
      value: bumpedDataVersion,
    }).onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: bumpedDataVersion },
    });

    res.json({ success: true, ...responseExtra });
  } catch (error) {
    console.error("Cloud SQL sync save failed:", error);

    // Drizzle typically wraps the real underlying postgres.js error in
    // .cause -- that's where the actually useful diagnostic fields live
    // (the specific error code, which table/constraint is involved),
    // not in the top-level .message, which usually just shows the query
    // text itself without explaining why it failed.
    const pgError: any = (error as any)?.cause || error;
    const parts: string[] = [];
    if (error instanceof Error) parts.push(error.message);
    if (pgError?.code) parts.push(`code: ${pgError.code}`);
    if (pgError?.detail) parts.push(`pg_detail: ${pgError.detail}`);
    if (pgError?.constraint_name || pgError?.constraint) parts.push(`constraint: ${pgError.constraint_name || pgError.constraint}`);
    if (pgError?.table_name || pgError?.table) parts.push(`table: ${pgError.table_name || pgError.table}`);
    const detail = parts.length > 0 ? parts.join(" | ") : String(error);

    res.status(500).json({ error: `Failed to sync updates to Cloud SQL database. Detail: ${detail}` });
  }
});

// 4. Secure Checkout API
app.get("/api/map/config", async (req: any, res: any) => {
  const ms = await loadMapSettings().catch(() => null);
  // Google map images when chosen in Admin > Map & Coverage (and the key
  // works); otherwise the free OpenStreetMap images.
  const google = await googleTileConfig().catch(() => null);
  res.set("Cache-Control", "no-store");
  res.json({
    tileUrl: google?.tileUrl || MAP_TILE_URL,
    attribution: google?.attribution || MAP_TILE_ATTRIBUTION,
    maxZoom: google?.maxZoom || 19,
    defaultCenter: { lat: 8.4966, lng: 4.5421 },
    provider: google ? "google" : "osm",
    coverage: ms?.coverageEnabled && ms.areas.length ? { areas: ms.areas, message: ms.coverageMessage } : null,
  });
});

// Price preview for the checkout screen -- the exact same calculation the
// real checkout uses, so what the customer sees is what they pay.
app.post("/api/checkout/quote", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const { vendorId, items, deliveryAddress, orderType, deliveryLat, deliveryLng, batch } = req.body || {};
    if (!vendorId) return res.status(400).json({ error: "Missing vendor." });
    const isReceiptPickup = orderType === "receipt_pickup";
    const hasPin = validCoord(deliveryLat, deliveryLng);
    const q = await quoteOrder({
      vendorId, items: Array.isArray(items) ? items : [], deliveryAddress: deliveryAddress || "", isReceiptPickup,
      lat: hasPin ? deliveryLat : null, lng: hasPin ? deliveryLng : null, batch: !!batch,
    });
    if ("error" in q) return res.status(400).json({ error: q.error });
    const cov = hasPin ? await checkCoverage(deliveryLat, deliveryLng) : { ok: true } as any;
    const mapCfgQ = await loadMapSettings();
    const coverageOnQ = mapCfgQ.coverageEnabled && mapCfgQ.areas.length > 0;
    res.json({
      outsideCoverage: !cov.ok, coverageMessage: cov.ok ? null : cov.message,
      subtotal: q.subtotal, deliveryFee: q.deliveryFee, normalDeliveryFee: q.normalDeliveryFee, serviceFee: q.serviceFee, tax: q.tax, total: q.total,
      distanceKm: q.distanceKm, usedDistance: q.usedDistance, pricingMode: q.pricingMode, outOfRange: q.outOfRange, maxKm: q.maxKm,
      vendorHasLocation: q.vendorHasLocation,
      pinRequired: !isReceiptPickup && ((q.pricingMode !== "zones" && q.vendorHasLocation) || coverageOnQ),
    });
  } catch (e) {
    console.error("Quote failed:", e);
    res.status(500).json({ error: "Couldn't calculate the price. Please try again." });
  }
});

// -------------------------------------------------------------
// LIVE RIDER TRACKING
// -------------------------------------------------------------
const lastLocationWrite = new Map<string, number>();

// Rider's phone reports its position (every ~10-15 s while delivering).
app.post("/api/rider/location", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    if (!reqUser) return res.status(401).json({ error: "Please log in." });
    const { lat, lng } = req.body || {};
    if (!validCoord(lat, lng)) return res.status(400).json({ error: "Bad location." });
    const myRiders = await db.select({ id: riders.id, status: riders.status }).from(riders).where(eq(riders.userId, reqUser.id));
    const approved = myRiders.filter((r: any) => r.status === "approved").map((r: any) => r.id);
    if (approved.length === 0) return res.status(403).json({ error: "Riders only." });

    const now = Date.now();
    if (now - (lastLocationWrite.get(reqUser.id) || 0) < 4000) return res.json({ success: true, throttled: true });
    lastLocationWrite.set(reqUser.id, now);

    const at = new Date(now).toISOString();
    await db.update(riders).set({ lastLat: lat, lastLng: lng, lastLocationAt: at } as any).where(inArray(riders.id, approved));

    // Forward only to the customers whose food this rider is carrying now.
    const active = await db.select({ id: orders.id, customerId: orders.customerId, riderId: orders.riderId }).from(orders)
      .where(and(inArray(orders.riderId, approved), eq(orders.status, "out_for_delivery")));
    for (const o of active as any[]) {
      const evt = { orderId: o.id, lat, lng, at };
      io.to(o.customerId).emit("rider_location", evt);
      io.to("admin").emit("rider_location", evt);
    }
    io.to("admin").emit("rider_position", { riderId: approved[0], lat, lng, at });
    res.json({ success: true, activeDeliveries: active.length });
  } catch (e) {
    console.error("Rider location failed:", e);
    res.status(500).json({ error: "Failed" });
  }
});

// Map data for one order: restaurant pin, drop-off pin, and -- while it's
// on the way -- the rider's latest position. Customer of the order,
// its vendor, its rider, or admin/staff with manage_orders only.
app.get("/api/orders/:id/tracking", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    if (!reqUser) return res.status(401).json({ error: "Please log in." });
    const order: any = (await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1))[0];
    if (!order) return res.status(404).json({ error: "Order not found." });
    const vendor: any = (await db.select().from(vendors).where(eq(vendors.id, order.vendorId)).limit(1))[0];
    const rider: any = order.riderId ? (await db.select().from(riders).where(eq(riders.id, order.riderId)).limit(1))[0] : null;
    const allowed = order.customerId === reqUser.id || vendor?.userId === reqUser.id || rider?.userId === reqUser.id
      || isAdminUser(reqUser) || (await hasPermission(reqUser, "manage_orders"));
    if (!allowed) return res.status(403).json({ error: "Forbidden" });

    const showRider = order.status === "out_for_delivery" && rider && validCoord(rider.lastLat, rider.lastLng);
    res.json({
      status: order.status,
      vendor: vendor && validCoord(vendor.latitude, vendor.longitude) ? { lat: vendor.latitude, lng: vendor.longitude, name: vendor.name } : null,
      dropoff: validCoord(order.deliveryLat, order.deliveryLng) ? { lat: order.deliveryLat, lng: order.deliveryLng, address: order.deliveryAddress } : null,
      rider: showRider ? { lat: rider.lastLat, lng: rider.lastLng, at: rider.lastLocationAt, name: rider.name } : null,
      distanceKm: order.deliveryDistanceKm,
    });
  } catch (e) {
    res.status(500).json({ error: "Failed" });
  }
});

// Delivery pricing settings (admins, or staff with the settings permission).
app.get("/api/admin/delivery-pricing", verifyTokenOptional, async (req: any, res: any) => {
  try {
    if (!req.user || !(isAdminUser(req.user) || (await hasPermission(req.user, "view_settings")))) return res.status(403).json({ error: "Forbidden" });
    const settings = await loadPricingSettings();
    const missingPins = await db.select({ id: vendors.id, name: vendors.name }).from(vendors).where(and(eq(vendors.status, "approved"), isNull(vendors.latitude)));
    res.json({ pricing: settings.pricing, defaults: DEFAULT_DELIVERY_PRICING, vendorsWithoutPin: missingPins });
  } catch (e) {
    res.status(500).json({ error: "Failed" });
  }
});

app.post("/api/admin/delivery-pricing", verifyTokenOptional, async (req: any, res: any) => {
  try {
    if (!req.user || !(isAdminUser(req.user) || (await hasPermission(req.user, "view_settings")))) return res.status(403).json({ error: "Forbidden" });
    const b = req.body || {};
    const num = (v: any, min: number, max: number) => { const n = Number(v); return isFinite(n) && n >= min && n <= max ? n : null; };
    const mode = ["zones", "distance", "distance_zones"].includes(b.mode) ? b.mode : null;
    const cfg = {
      mode,
      baseFee: num(b.baseFee, 0, 100000),
      baseKm: num(b.baseKm, 0, 50),
      perKm: num(b.perKm, 0, 20000),
      minFee: num(b.minFee, 0, 100000),
      roadFactor: num(b.roadFactor, 1, 3),
      roundTo: num(b.roundTo, 0, 1000),
      defaultMaxKm: num(b.defaultMaxKm, 0.5, 200),
    };
    const bad = Object.entries(cfg).filter(([, v]) => v === null).map(([k]) => k);
    if (bad.length) return res.status(400).json({ error: `Check these values: ${bad.join(", ")}` });
    await db.insert(systemSettings).values({ key: "deliveryPricing", value: JSON.stringify(cfg) })
      .onConflictDoUpdate({ target: systemSettings.key, set: { value: JSON.stringify(cfg) } });
    await db.insert(auditLogs).values({
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      userId: req.user.id, action: "DELIVERY_PRICING_UPDATED", resource: "deliveryPricing",
      details: JSON.stringify(cfg), createdAt: new Date().toISOString(),
    });
    res.json({ success: true, pricing: cfg });
  } catch (e) {
    console.error("Save delivery pricing failed:", e);
    res.status(500).json({ error: "Failed to save." });
  }
});

// Admin map: every rider who reported a position in the last 30 minutes.
app.get("/api/admin/rider-locations", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    if (!reqUser || !(isAdminUser(reqUser) || (await hasPermission(reqUser, "manage_orders")) || (await hasPermission(reqUser, "manage_riders")))) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const since = new Date(Date.now() - 30 * 60000).toISOString();
    const rows: any[] = await db.select().from(riders).where(gt(riders.lastLocationAt, since));
    const active: any[] = rows.length ? await db.select({ id: orders.id, riderId: orders.riderId, vendorName: orders.vendorName, customerName: orders.customerName, status: orders.status })
      .from(orders).where(and(inArray(orders.riderId, rows.map((r) => r.id)), inArray(orders.status, ["accepted", "preparing", "ready", "out_for_delivery"]))) : [];
    res.json({
      riders: rows.filter((r) => validCoord(r.lastLat, r.lastLng)).map((r) => ({
        id: r.id, name: r.name, phone: r.phone, lat: r.lastLat, lng: r.lastLng, at: r.lastLocationAt, isAvailable: r.isAvailable,
        orders: active.filter((o) => o.riderId === r.id),
      })),
    });
  } catch (e) {
    res.status(500).json({ error: "Failed" });
  }
});

app.post("/api/checkout", verifyTokenOptional, async (req: any, res: any) => {
  try {
    // Check the login FIRST (before uploading receipt images etc.).
    if (!req.user) {
      return res.status(403).json({ error: `Unauthorized: Invalid JWT token. Details: ${req.jwtError || 'Missing token'}` });
    }
    const { customerName, customerPhone, vendorId, vendorName, items, deliveryAddress, paymentMethod, serviceFee, deliveryFee, tax, receiptImage: rawReceiptImage, orderType, receiptImageOrQr: rawReceiptImageOrQr, receiptNote, batchDate, batchTime, specialInstructions, deliveryLat, deliveryLng } = req.body;

    const isReceiptPickup = orderType === "receipt_pickup";
    // Free-text from the customer -- trim and cap length defensively,
    // same principle as any other free-text field accepted from a client.
    const sanitizedSpecialInstructions = typeof specialInstructions === "string" && specialInstructions.trim()
      ? specialInstructions.trim().slice(0, 500)
      : null;

    // Upload to the PRIVATE bucket if this is genuine base64 image data;
    // uploadPrivateImage returns null (never throws) for anything that
    // isn't a real image data URI -- including the "PRESET_INVOICE_1" /
    // "PRESET_QR_2" sentinel strings, which aren't real uploads at all --
    // and for any R2 failure, so this always falls back to the original
    // value unchanged. Nothing about order placement itself depends on
    // this succeeding.
    const receiptImage = rawReceiptImage ? (await uploadPrivateImage(rawReceiptImage, "receipts")) || rawReceiptImage : rawReceiptImage;
    const receiptImageOrQr = rawReceiptImageOrQr ? (await uploadPrivateImage(rawReceiptImageOrQr, "receipts")) || rawReceiptImageOrQr : rawReceiptImageOrQr;



    // Always trust the verified JWT for identity — never a client-supplied ID.
    // A client-sent customerId can drift out of sync with the real logged-in
    // user (stale cache, re-registration, etc.), so it's no longer accepted.
    const customerId = req.user.id;

    // Site maintenance lock: blocks real order placement even if someone
    // bypasses the frontend maintenance screen and hits this endpoint
    // directly. Admin/employee/super_admin sessions are exempt, matching
    // the same exemption used on the frontend maintenance screen.
    const maintenanceSetting = await db.select().from(systemSettings).where(eq(systemSettings.key, "maintenanceMode"));
    const isMaintenanceOn = maintenanceSetting[0]?.value === "true";
    if (isMaintenanceOn) {
      const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];
      const reqUser = req.user;
      const isAdmin = reqUser && (reqUser.roles?.includes("admin") || reqUser.roles?.includes("super_admin") || reqUser.roles?.includes("employee") || reqUser.role === "admin" || reqUser.role === "super_admin" || reqUser.role === "employee" || superAdminEmails.includes(reqUser.email));
      if (!isAdmin) {
        return res.status(503).json({ error: "Owode Food is currently under maintenance. Please check back shortly." });
      }
    }

    if (!vendorId || (!isReceiptPickup && (!items || !Array.isArray(items)))) {
      return res.status(400).json({ error: "Missing required checkout fields" });
    }

    const orderId = "owf-" + Math.random().toString(36).substring(2, 8).toUpperCase();

    // Validate batch delivery selection server-side. A client could try to
    // claim a batch discount for a time that's fictional or already past
    // its cutoff -- this closes that gap without rebuilding the whole
    // fee-trust model (delivery fee itself is still client-computed,
    // consistent with how it already worked before batching existed).
    let validatedBatchDate: string | null = null;
    let validatedBatchTime: string | null = null;
    if (batchDate && batchTime) {
      const batchSettingsRows = await db.select().from(systemSettings).where(
        inArray(systemSettings.key, ["batchDeliverySystemEnabled", "batchDeliveryTimes", "batchCutoffMinutes", "batchExcludedZones"])
      );
      const batchSettingsMap: Record<string, string> = {};
      for (const s of batchSettingsRows) batchSettingsMap[s.key] = s.value;

      const systemEnabled = batchSettingsMap.batchDeliverySystemEnabled !== "false";
      if (!systemEnabled) {
        return res.status(400).json({ error: "Batch delivery is not currently available. Please order now instead." });
      }

      let batchTimes: string[] = [];
      try { batchTimes = JSON.parse(batchSettingsMap.batchDeliveryTimes || "[]"); } catch {}
      const platformCutoffMinutes = Number(batchSettingsMap.batchCutoffMinutes || 60);
      let excludedZones: string[] = [];
      try { excludedZones = JSON.parse(batchSettingsMap.batchExcludedZones || "[]"); } catch {}

      const vendorForBatch = await db.select().from(vendors).where(eq(vendors.id, vendorId)).limit(1);
      const vendorBatchEnabled = vendorForBatch[0]?.batchDeliveryEnabled !== false;
      const effectiveCutoffMinutes = vendorForBatch[0]?.batchCutoffOverrideMinutes ?? platformCutoffMinutes;

      const isZoneExcluded = excludedZones.some(z => deliveryAddress?.toLowerCase().includes(z.toLowerCase()));

      if (!batchTimes.includes(batchTime)) {
        return res.status(400).json({ error: "That batch time is not currently offered." });
      }
      if (!vendorBatchEnabled) {
        return res.status(400).json({ error: "This vendor is not currently participating in batch delivery." });
      }
      if (isZoneExcluded) {
        return res.status(400).json({ error: "Batch delivery is not available for this delivery zone." });
      }

      // Explicitly West Africa Time (+01:00) -- without this, this string
      // gets parsed using whatever timezone the server process happens
      // to be running in (typically UTC on a cloud VPS), while the
      // customer's own browser correctly parses the identical string as
      // Nigeria time. That mismatch meant this check could reject a
      // batch slot the frontend had just shown as open, regardless of
      // how early the order was actually placed.
      const batchDateTime = new Date(`${batchDate}T${batchTime}:00+01:00`);
      const cutoffTime = new Date(batchDateTime.getTime() - effectiveCutoffMinutes * 60000);
      if (isNaN(batchDateTime.getTime()) || new Date() > cutoffTime) {
        return res.status(400).json({ error: "That batch's ordering window has closed. Please choose a different batch or order now." });
      }

      validatedBatchDate = batchDate;
      validatedBatchTime = batchTime;
    }

    // 1. PRICE THE ORDER ON THE SERVER. Item prices, add-on prices,
    // quantities, delivery fee, service fee and VAT all come from the
    // database + admin settings -- never from the browser. (Before, the
    // fees and add-on prices were accepted exactly as the phone sent them,
    // so a modified request could pay ₦0 delivery/service.)
    const hasPin = validCoord(deliveryLat, deliveryLng);
    const quote = await quoteOrder({
      vendorId,
      items: isReceiptPickup ? [] : items,
      deliveryAddress: deliveryAddress || "",
      isReceiptPickup,
      lat: hasPin ? deliveryLat : null,
      lng: hasPin ? deliveryLng : null,
      batch: !!(validatedBatchDate && validatedBatchTime),
    });
    if ("error" in quote) {
      return res.status(400).json({ error: quote.error });
    }
    if (quote.outOfRange) {
      return res.status(400).json({ error: `Sorry, ${quote.vendor.name} doesn't deliver that far (${quote.distanceKm} km; limit ${quote.maxKm} km).` });
    }
    if (!isReceiptPickup && quote.pricingMode !== "zones" && quote.vendorHasLocation && !hasPin) {
      return res.status(400).json({ error: "Please set your delivery location on the map so we can calculate your delivery fee." });
    }
    // Delivery coverage set by admin on the map (Admin > Map & Coverage).
    {
      const mapCfg = await loadMapSettings();
      const coverageOn = mapCfg.coverageEnabled && mapCfg.areas.length > 0;
      if (coverageOn && !isReceiptPickup && !hasPin) {
        return res.status(400).json({ error: "Please set your delivery location on the map so we can confirm we deliver there." });
      }
      if (coverageOn && hasPin) {
        const cov = await checkCoverage(deliveryLat, deliveryLng);
        if (!cov.ok) return res.status(400).json({ error: cov.message, outsideCoverage: true });
      }
    }
    // If what the customer saw differs from the real price (settings
    // changed, surge switched on, stale app), don't silently charge a
    // different amount -- send the fresh quote back for them to confirm.
    const clientFees = Math.round(Number(serviceFee || 0) + Number(deliveryFee || 0) + Number(tax || 0));
    const serverFees = quote.serviceFee + quote.deliveryFee + quote.tax;
    if (Math.abs(clientFees - serverFees) > 1 && !req.body?.acceptServerQuote) {
      return res.status(409).json({
        error: "Prices have just been updated. Please check the new total and place your order again.",
        priceChanged: true,
        quote: { subtotal: quote.subtotal, deliveryFee: quote.deliveryFee, serviceFee: quote.serviceFee, tax: quote.tax, total: quote.total, distanceKm: quote.distanceKm },
      });
    }

    const calculatedTotal = quote.subtotal;
    const validServiceFee = quote.serviceFee;
    const validDeliveryFee = quote.deliveryFee;
    const validTax = quote.tax;
    const serverLines = quote.lines;
    const finalTotal = calculatedTotal + validServiceFee + validDeliveryFee + validTax;

    // 2. Wallet Deductions if paymentMethod is wallet
    if (paymentMethod === "wallet") {
      const userTransactions = await db.select().from(walletTransactions).where(eq(walletTransactions.userId, customerId));
      const balance = userTransactions.reduce((acc, tx) => {
        if (tx.status !== "approved") return acc;
        return tx.type === "deposit" || tx.type === "refund" ? acc + tx.amount : acc - tx.amount;
      }, 0);

      if (balance < finalTotal) {
        return res.status(400).json({ error: "Insufficient wallet balance" });
      }

      // Deduct
      await db.insert(walletTransactions).values({
        id: Math.random().toString(36).substring(2, 11),
        userId: customerId,
        userName: customerName,
        amount: finalTotal,
        type: "purchase",
        status: "approved",
        createdAt: new Date().toISOString(),
        note: `Order payment for vendor: ${vendorName}`
      });
    }

    // 3. Create Order
    const isBankTransfer = paymentMethod === "bank_transfer" || paymentMethod.toLowerCase().includes("bank transfer");
    const initialStatus = isBankTransfer ? "awaiting_payment_verification" : "pending";
    await db.insert(orders).values({
      id: orderId,
      customerId,
      customerName,
      customerPhone,
      vendorId,
      vendorName,
      status: initialStatus,
      totalAmount: finalTotal,
      deliveryAddress,
      paymentMethod,
      serviceFee: validServiceFee,
      deliveryFee: validDeliveryFee,
      tax: validTax,
      deliveryLat: hasPin ? deliveryLat : null,
      deliveryLng: hasPin ? deliveryLng : null,
      deliveryDistanceKm: quote.distanceKm,
      paymentReceiptUrl: receiptImage || null,
      orderType: orderType || "standard",
      receiptImageOrQr: receiptImageOrQr || null,
      receiptNote: receiptNote || null,
      batchDate: validatedBatchDate,
      batchTime: validatedBatchTime,
      specialInstructions: sanitizedSpecialInstructions,
      createdAt: new Date().toISOString()
    });

    if (!isReceiptPickup) {
      for (const item of serverLines) {
        await db.insert(orderItems).values({
          id: Math.random().toString(36).substring(2, 11),
          orderId,
          productId: item.productId,
          name: item.name,
          price: item.price, // database price, not the browser's
          quantity: item.quantity,
          selectedAddons: item.selectedAddons?.length ? item.selectedAddons : null,
        });
      }
    }

    const newOrderPayload = {
      id: orderId,
      customerId,
      customerName,
      customerPhone,
      vendorId,
      vendorName,
      status: initialStatus,
      totalAmount: finalTotal,
      deliveryAddress,
      paymentMethod,
      serviceFee: validServiceFee,
      deliveryFee: validDeliveryFee,
      tax: validTax,
      deliveryLat: hasPin ? deliveryLat : null,
      deliveryLng: hasPin ? deliveryLng : null,
      deliveryDistanceKm: quote.distanceKm,
      paymentReceiptUrl: receiptImage || null,
      orderType: orderType || "standard",
      receiptImageOrQr: receiptImageOrQr || null,
      receiptNote: receiptNote || null,
      batchDate: validatedBatchDate,
      batchTime: validatedBatchTime,
      specialInstructions: sanitizedSpecialInstructions,
      createdAt: new Date().toISOString(),
      items: isReceiptPickup ? [] : serverLines.map((item: any) => ({
        id: Math.random().toString(36).substring(2, 11),
        orderId,
        productId: item.productId,
        name: item.name,
        price: item.price,
        quantity: item.quantity
      }))
    };

    // Emit Socket Event (To be added via Socket.io later)
    io.to(vendorId).emit("new_order", { orderId, vendorId, order: newOrderPayload });
    io.to("admin").emit("new_order", { orderId, vendorId, order: newOrderPayload });
    // Receipt pickups go straight to riders (no kitchen step).
    if (isReceiptPickup && initialStatus === "pending") {
      db.select().from(orders).where(eq(orders.id, orderId)).limit(1)
        .then((rows) => rows[0] && postJobToRiders(rows[0]))
        .catch((e) => console.error("[riders-bot] receipt post failed:", e));
    }

    // Web Push Notification to Vendor and Admin
    // (Subscriptions are stored under USER IDs -- this used to send to the
    // vendor record's ID, which never matched, so vendors got nothing.)
    vendorUserId(vendorId).then(vUser => {
      if (vUser) sendPushToUsers([vUser], { title: "New order received! 🔔", body: `Order #${orderId} for ₦${finalTotal.toLocaleString()}`, url: "/vendor/orders", tag: `neworder-${orderId}`, urgent: true });
    }).catch(() => {});
    sendPushToUsers(["admin"], { title: "New platform order", body: `Order #${orderId} placed at ${vendorName}`, url: "/admin/orders", tag: `neworder-admin-${orderId}` });

    // Telegram order alert -- fire-and-forget, never blocks the response.
    // Bank-transfer orders with a receipt attached get the receipt image
    // itself with the order details as the caption; everything else gets
    // the plain text alert.
    const escapeHtml = (str: string) => String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

    // Item list with addons, since admin's own order detail view was
    // fixed to show these -- Telegram should carry the same information,
    // not just the order total, so a vendor/rider can act on the alert
    // without needing to open the admin panel first.
    const itemsListText = (items || []).map((item: any) => {
      const addonTotal = (item.selectedAddons || []).reduce((s: number, a: any) => s + ((a.price ?? 0) * (a.quantity ?? 1)), 0);
      const rowTotal = ((item.price ?? 0) + addonTotal) * item.quantity;
      let line = `• ${escapeHtml(item.name)} x${item.quantity}`;
      if (item.selectedAddons && item.selectedAddons.length > 0) {
        const addonsText = item.selectedAddons.map((a: any) => `${escapeHtml(a.name)}${a.quantity && a.quantity > 1 ? ` x${a.quantity}` : ""}`).join(", ");
        line += ` (+ ${addonsText})`;
      }
      line += ` — ₦${rowTotal.toLocaleString()}`;
      return line;
    }).join("\n");

    const telegramCaption =
      `🔔 <b>New Order Received!</b>\n\n` +
      `<b>Order:</b> #${orderId}\n` +
      `<b>Vendor:</b> ${escapeHtml(vendorName)}\n` +
      `<b>Customer:</b> ${escapeHtml(customerName)}\n` +
      `<b>Phone:</b> ${escapeHtml(customerPhone)}\n` +
      (isReceiptPickup ? "" : `<b>Delivery Address:</b> ${escapeHtml(deliveryAddress)}\n`) +
      (validatedBatchDate && validatedBatchTime
        ? `<b>⏰ Batch Delivery:</b> Scheduled for ${escapeHtml(validatedBatchDate)} @ ${escapeHtml(validatedBatchTime)} (not immediate)\n`
        : "") +
      `<b>Amount:</b> ₦${finalTotal.toLocaleString()}\n` +
      `<b>Payment:</b> ${escapeHtml(paymentMethod)}` +
      (itemsListText ? `\n\n<b>Items:</b>\n${itemsListText}` : "");

    if (isBankTransfer && receiptImage) {
      // Telegram gets the ORIGINAL raw image data, not the R2-converted
      // value -- sendTelegramPhoto already handles raw base64 correctly
      // by uploading it directly to Telegram, no external fetch needed.
      // The R2 proxy URL stored in the database is relative and requires
      // our own auth, so Telegram's servers could never actually load it
      // -- and even if it were absolute, routing it back through our own
      // server would add back exactly the bandwidth this migration exists
      // to remove.
      sendTelegramPhoto(telegramCaption, rawReceiptImage);
    } else if (isBankTransfer) {
      sendTelegramNotification(`${telegramCaption}\n\n⚠️ No receipt attached yet.`);
    } else {
      sendTelegramNotification(telegramCaption);
    }

    // Receipt-pickup orders carry a second, entirely separate image -- the
    // pickup receipt/voucher itself (proof of WHAT to collect), distinct
    // from receiptImage above (proof of payment). A single order can
    // legitimately have both at once, so this fires independently and
    // always as its own message, never replacing the block above.
    if (isReceiptPickup && receiptImageOrQr) {
      const pickupCaption =
        `📦 <b>Pickup Receipt/Voucher</b>\n\n` +
        `<b>Order:</b> #${orderId}\n` +
        `<b>Vendor:</b> ${escapeHtml(vendorName)}\n` +
        `<b>Customer:</b> ${escapeHtml(customerName)}\n` +
        (receiptNote ? `<b>Note:</b> ${escapeHtml(receiptNote)}\n` : "");
      // Same reasoning as the payment receipt above -- Telegram needs the
      // original raw image data, not the R2 proxy URL stored in the DB.
      sendTelegramPhoto(pickupCaption, rawReceiptImageOrQr);
    }

    // Bump the general-purpose data version so other open tabs/devices know
    // to refresh (this endpoint is outside the sync/save switch above).
    try {
      const bumpedDataVersion = Date.now().toString();
      await db.insert(systemSettings).values({
        key: "dataVersion",
        value: bumpedDataVersion,
      }).onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: bumpedDataVersion },
      });
    } catch (e) {
      console.error("Failed to bump dataVersion after checkout:", e);
    }

    res.json({ success: true, orderId, finalTotal });
  } catch (error) {
    console.error("Checkout failed:", error);
    res.status(500).json({ error: "Checkout process failed." });
  }
});

// 5. Secure Wallet Funding API
app.post("/api/wallet/fund", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const { userName, amount, gateway, reference } = req.body;

    if (!req.user) {
      return res.status(403).json({ error: "Unauthorized: Invalid JWT token." });
    }

    // Always trust the verified JWT for identity — never a client-supplied ID.
    const userId = req.user.id;

    if (!amount || amount <= 0) {
      return res.status(400).json({ error: "Invalid funding request" });
    }

    // In a production app, VERIFY the payment with the gateway here using their Secret Key.
    // e.g. const paystackRes = await axios.get(`https://api.paystack.co/transaction/verify/${reference}`, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET}` } });
    // if (paystackRes.data.data.status !== "success") throw new Error("Payment not verified");
    const isVerified = true; // Simulated Secure Verification

    if (!isVerified) {
      return res.status(400).json({ error: "Payment verification failed" });
    }

    const txId = Math.random().toString(36).substring(2, 11);
    await db.transaction(async (tx) => {
      await tx.insert(walletTransactions).values({
        id: txId,
        userId,
        userName,
        amount,
        type: "deposit",
        status: gateway === "bank_transfer" ? "pending" : "approved",
        gateway,
        reference,
        createdAt: new Date().toISOString(),
        note: `Wallet funding via ${gateway}`
      });

      await tx.insert(auditLogs).values({
        id: Math.random().toString(36).substring(2, 11),
        userId,
        action: "WALLET_FUND",
        resource: `walletTransactions:${txId}`,
        details: `Funded ${amount} NGN via ${gateway}`,
        createdAt: new Date().toISOString()
      });
    });

    res.json({ success: true, transactionId: txId });
  } catch (error) {
    console.error("Wallet funding failed:", error);
    res.status(500).json({ error: "Failed to process wallet funding." });
  }
});

// 6. Web Push Subscription API
// The app asks for the public key instead of hardcoding it, so the key the
// browser subscribes with always matches the one the server signs with.
app.get("/api/push/public-key", (req: any, res: any) => {
  if (!pushEnabled) return res.json({ enabled: false, publicKey: null });
  res.json({ enabled: true, publicKey: vapidPublicKey });
});

app.post("/api/push/subscribe", verifyTokenOptional, async (req: any, res: any) => {
  try {
    const { subscription } = req.body;
    if (!req.user || !subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: "Invalid request" });
    }
    const endpoint = String(subscription.endpoint);
    const isSuperAdmin = req.user.roles?.includes("super_admin") || req.user.roles?.includes("admin");

    // A device belongs to whoever is logged in on it NOW. If a rider logs
    // out and a customer logs in on the same phone, the rider's job alerts
    // must stop arriving there.
    await db.delete(pushSubscriptions).where(
      and(eq(pushSubscriptions.endpoint, endpoint), sql`${pushSubscriptions.userId} <> ${req.user.id}`)
    );

    const rowsToEnsure = [req.user.id, ...(isSuperAdmin ? ["admin"] : [])];
    for (const uid of rowsToEnsure) {
      const exists = await db.select().from(pushSubscriptions).where(
        and(eq(pushSubscriptions.userId, uid), eq(pushSubscriptions.endpoint, endpoint))
      ).limit(1);
      if (exists.length === 0) {
        await db.insert(pushSubscriptions).values({
          id: "ps_" + crypto.randomBytes(8).toString("hex"),
          userId: uid,
          endpoint,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
          createdAt: new Date().toISOString()
        });
      } else if (exists[0].p256dh !== subscription.keys.p256dh || exists[0].auth !== subscription.keys.auth) {
        await db.update(pushSubscriptions).set({ p256dh: subscription.keys.p256dh, auth: subscription.keys.auth }).where(eq(pushSubscriptions.id, exists[0].id));
      }
    }
    res.json({ success: true });
  } catch (error) {
    console.error("Push subscribe failed:", error);
    res.status(500).json({ error: "Failed to subscribe." });
  }
});

// -------------------------------------------------------------
// DELIVERY CODE + PROOF OF DELIVERY
// -------------------------------------------------------------
const MAX_DELIVERY_CODE_ATTEMPTS = 5;

async function ensureDeliveryCode(orderId: string): Promise<string> {
  const existing = await db.select().from(deliveryCodes).where(eq(deliveryCodes.orderId, orderId)).limit(1);
  if (existing.length > 0) return existing[0].code;
  const code = crypto.randomInt(1000, 10000).toString();
  await db.insert(deliveryCodes).values({ orderId, code, attempts: 0, createdAt: new Date().toISOString() }).onConflictDoNothing();
  const saved = await db.select().from(deliveryCodes).where(eq(deliveryCodes.orderId, orderId)).limit(1);
  return saved[0]?.code || code;
}

function isAdminUser(u: any): boolean {
  return !!u && (u.roles?.includes("admin") || u.roles?.includes("super_admin") || u.role === "admin" || u.role === "super_admin" || SUPER_ADMIN_EMAILS_SOCKET.includes(u.email));
}

// Customer (or admin) reads their code. Never available to riders/vendors.
app.get("/api/orders/:id/delivery-code", verifyTokenOptional, async (req: any, res: any) => {
  try {
    if (!req.user) return res.status(401).json({ error: "Please log in." });
    const rows = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
    if (rows.length === 0) return res.status(404).json({ error: "Order not found." });
    const order: any = rows[0];
    const allowed = order.customerId === req.user.id || isAdminUser(req.user) || (await hasPermission(req.user, "manage_orders"));
    if (!allowed) return res.status(403).json({ error: "Forbidden" });

    if (order.status !== "out_for_delivery" || order.orderType === "receipt_pickup") {
      return res.json({ code: null, status: order.status });
    }
    const code = await ensureDeliveryCode(order.id);
    res.json({ code, status: order.status });
  } catch (error) {
    console.error("Delivery code lookup failed:", error);
    res.status(500).json({ error: "Could not load the delivery code." });
  }
});

// Rider completes a delivery: must give the customer's code + a photo.
app.post("/api/orders/:id/confirm-delivery", authLimiter, verifyTokenOptional, async (req: any, res: any) => {
  try {
    const reqUser = req.user;
    if (!reqUser) return res.status(401).json({ error: "Please log in." });
    const { code, photo, lat, lng } = req.body || {};

    const rows = await db.select().from(orders).where(eq(orders.id, req.params.id)).limit(1);
    if (rows.length === 0) return res.status(404).json({ error: "Order not found." });
    const order: any = rows[0];

    const myRiderRows = await db.select({ id: riders.id }).from(riders).where(eq(riders.userId, reqUser.id));
    const isAssignedRider = !!order.riderId && (myRiderRows.some((r: any) => r.id === order.riderId) || order.riderId === reqUser.id);
    if (!isAssignedRider) return res.status(403).json({ error: "This delivery isn't assigned to you." });
    if (order.status === "delivered") return res.json({ success: true, alreadyDelivered: true });
    if (order.status !== "out_for_delivery") return res.status(400).json({ error: "This order isn't out for delivery." });

    if (typeof photo !== "string" || !photo.startsWith("data:image/")) {
      return res.status(400).json({ error: "Please take a photo of the delivered order." });
    }

    const codeRow = (await db.select().from(deliveryCodes).where(eq(deliveryCodes.orderId, order.id)).limit(1))[0];
    const expected = codeRow?.code || (await ensureDeliveryCode(order.id));
    const attempts = codeRow?.attempts || 0;
    if (attempts >= MAX_DELIVERY_CODE_ATTEMPTS) {
      return res.status(429).json({ error: "Too many wrong codes. Please call support/admin to complete this delivery.", locked: true });
    }

    const given = String(code || "").replace(/\D/g, "");
    const a = Buffer.from(given.padEnd(4, "x"));
    const b = Buffer.from(expected.padEnd(4, "x"));
    const matches = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!matches) {
      await db.update(deliveryCodes).set({ attempts: attempts + 1 }).where(eq(deliveryCodes.orderId, order.id));
      const left = MAX_DELIVERY_CODE_ATTEMPTS - (attempts + 1);
      return res.status(400).json({
        error: left > 0 ? `Wrong code. ${left} attempt${left === 1 ? "" : "s"} left. Ask the customer to check their OwodeFood app.` : "Wrong code. This delivery is now locked -- please call support/admin.",
        attemptsLeft: Math.max(0, left),
        locked: left <= 0,
      });
    }

    // Code is right -- save the photo (private bucket: only viewable
    // through the logged-in proxy). A storage hiccup must not stop a real,
    // code-verified delivery from completing, so failure is logged only.
    let proofUrl: string | null = null;
    try {
      proofUrl = await uploadPrivateImage(photo, `delivery-proofs/${order.id}`);
    } catch (e) {
      console.error("Delivery proof upload failed:", e);
    }

    const deliveredAt = new Date().toISOString();
    await db.update(orders).set({
      status: "delivered",
      deliveredAt,
      deliveryProofUrl: proofUrl,
      deliveryConfirmedBy: "code",
    }).where(eq(orders.id, order.id));
    await db.delete(deliveryCodes).where(eq(deliveryCodes.orderId, order.id));

    await db.insert(auditLogs).values({
      id: `audit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      userId: reqUser.id,
      action: "ORDER_DELIVERED_WITH_CODE",
      resource: order.id,
      details: JSON.stringify({
        riderId: order.riderId,
        riderName: order.riderName,
        proofSaved: !!proofUrl,
        location: typeof lat === "number" && typeof lng === "number" ? { lat, lng } : null,
      }),
      createdAt: deliveredAt,
    });

    const updatedRow = (await db.select().from(orders).where(eq(orders.id, order.id)).limit(1))[0];
    // Always send the items with an order update: the customer's order
    // screen needs them, and an update without them used to blank it out.
    const updated = { ...updatedRow, items: await db.select().from(orderItems).where(eq(orderItems.orderId, order.id)) };

    // Live update to everyone involved.
    const rooms = new Set<string>(["admin", order.customerId, order.vendorId, order.riderId].filter(Boolean));
    for (const room of rooms) io.to(room).emit("sync_update", { type: "ORDER_UPSERT", payload: updated });
    await db.insert(systemSettings).values({ key: "dataVersion", value: Date.now().toString() })
      .onConflictDoUpdate({ target: systemSettings.key, set: { value: Date.now().toString() } });

    const vUser = await vendorUserId(order.vendorId);
    sendPushToUsers([order.customerId], { title: "Order delivered 🎉", body: `Your order from ${order.vendorName} has been delivered. Enjoy your meal!`, url: "/orders", tag: `order-${order.id}` });
    if (vUser) sendPushToUsers([vUser], { title: "Delivery confirmed ✅", body: `Order #${order.id.substring(0, 8)} was delivered and confirmed with the customer's code.`, url: "/vendor/orders", tag: `delivered-${order.id}` });

    res.json({ success: true, order: updated });
  } catch (error) {
    console.error("Confirm delivery failed:", error);
    res.status(500).json({ error: "Could not confirm the delivery. Please try again." });
  }
});

// Called on logout so a shared phone stops getting this account's alerts.
app.post("/api/push/unsubscribe", async (req: any, res: any) => {
  try {
    const endpoint = req.body?.endpoint;
    if (typeof endpoint === "string" && endpoint) {
      await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
    }
    res.json({ success: true });
  } catch {
    res.json({ success: false });
  }
});


// In-app chat (order chats + 24/7 support inbox) -- see src/server/chat.ts
registerChatRoutes(app, { io, verifyTokenOptional, sendPushToUsers, isAdminUser, isActiveEmployee, sendTelegram: sendTelegramNotification });
registerRiderTelegram(app, { io, verifyTokenOptional, sendPushToUsers, port: PORT, jwtSecret: JWT_SECRET });
registerExtraRoutes(app, { io, verifyTokenOptional, sendPushToUsers, isAdminUser, hasPermission });

// Structured logger
const logger = {
  server: (msg: string, ...args: any[]) => console.log(`[SERVER] ${new Date().toISOString()} - ${msg}`, ...args),
  db: (msg: string, ...args: any[]) => console.log(`[DB] ${new Date().toISOString()} - ${msg}`, ...args),
  error: (msg: string, ...args: any[]) => console.error(`[ERROR] ${new Date().toISOString()} - ${msg}`, ...args),
};

// Global Error Handlers
process.on("uncaughtException", (error) => {
  logger.error("Uncaught Exception:", error);
  process.exit(1);
});
process.on("unhandledRejection", (reason, promise) => {
  logger.error("Unhandled Rejection at:", promise, "reason:", reason);
  // process.exit(1); // Removed to prevent server crashes on intermittent DB timeouts
});

// Health check endpoint
app.get("/api/health", async (req, res) => {
  try {
    const dbStatus = await pool.query("SELECT 1 AS status");
    res.json({
      status: "healthy",
      database: dbStatus.rowCount === 1 ? "connected" : "error",
      timestamp: new Date().toISOString(),
      version: process.env.npm_package_version || "1.0.0"
    });
  } catch (err) {
    logger.error("Health check failed:", err);
    res.status(503).json({ status: "unhealthy", database: "disconnected" });
  }
});

function validateEnvironment() {
  const requiredEnvVars = ["DATABASE_URL", "JWT_SECRET"];
  const missing = requiredEnvVars.filter((v) => !process.env[v]);
  if (missing.length > 0) {
    logger.error(`Missing required environment variables: ${missing.join(", ")}`);
    process.exit(1);
  }
}

async function gracefulShutdown(signal: string) {
  logger.server(`Received ${signal}. Shutting down gracefully...`);
  server.close(async () => {
    logger.server("HTTP server closed.");
    try {
      await pool.end();
      logger.db("Database pool closed.");
      process.exit(0);
    } catch (err) {
      logger.error("Error during database pool closure:", err);
      process.exit(1);
    }
  });
  
  // Force close after 10s
  setTimeout(() => {
    logger.error("Could not close connections in time, forcefully shutting down");
    process.exit(1);
  }, 10000);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

// Serve frontend with Vite integration
async function startServer() {
  try {
    validateEnvironment();
    logger.server("Environment validated successfully.");

    if (process.env.RUN_MIGRATIONS_ON_STARTUP === "true" || process.env.NODE_ENV === "production") {
      logger.db("Running database migrations...");
      await runMigrations();
    }

    if (process.env.RUN_SEEDING_ON_STARTUP === "true" || process.env.NODE_ENV === "production") {
      logger.db("Running version-aware database seeding...");
      await seedDefaultData();
    }

    if (process.env.NODE_ENV !== "production" && !process.env.VERCEL) {
      const { createServer: createViteServer } = await import("vite");
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      
      // Serve static files with robust PWA update caching
      app.use(express.static(distPath, {
        setHeaders: (res, filePath) => {
          // Never cache entry points and service workers
          if (filePath.endsWith("index.html") || filePath.endsWith("sw.js") || filePath.endsWith("manifest.webmanifest")) {
            res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          } 
          // Heavily cache hashed assets (CSS/JS)
          else if (filePath.replace(/\\/g, "/").includes("/assets/")) {
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          }
        }
      }));

      // Catch-all route for SPA
      app.get("*", (req, res) => {
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.sendFile(path.join(distPath, "index.html"));
      });
    }

    if (!process.env.VERCEL) {
      server.listen(PORT, () => {
        logger.server(`Server running on port ${PORT}`);
        // Riders' Telegram bot: point it at our webhook.
        setupRiderBotWebhook().catch((e) => console.error("[riders-bot] setup failed:", e));
      });
    }
  } catch (error) {
    logger.error("Failed to start server:", error);
    process.exit(1);
  }
}

if (process.env.VERCEL !== "1") {
  startServer();
}

export default app;

