import React, { createContext, useContext, useState, useEffect, useRef } from "react";
import { syncPushSubscription, removePushSubscription } from "../pushClient";
import { io, Socket } from "socket.io-client";
import { User, Vendor, Product, Order, Rider, Address, Category, UserRole, OrderStatus, Addon, PaymentGateway, VendorCategory, VendorCategoryInfo, Employee, UserSavedAddress, ExtremeLocationTier, ExtremeLocation, Review, AppNotification, WalletTransaction, SystemSurgeConfig, LegalContent, ContactInfo, HomepageSection, Collection, HeroBannerConfig, ReceiptPickupConfig } from "../types";
import { hasRole } from "../roleHelper";
import { useUpdateManager } from './UpdateManagerContext';
import { notifyUser } from "../notify";

// Read state for platform-wide ("all") announcements is per person, so it
// lives on this device rather than on the shared database row.
const ANNOUNCEMENT_READ_KEY = "fd_read_announcements";
const ANNOUNCEMENT_HIDDEN_KEY = "fd_hidden_announcements";
function loadIdSet(key: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(key) || "[]")); } catch { return new Set(); }
}
function saveIdSet(key: string, ids: Set<string>) {
  try { localStorage.setItem(key, JSON.stringify(Array.from(ids).slice(-300))); } catch { /* ignore */ }
}
function apiHeaders(): Record<string, string> {
  const token = localStorage.getItem("fd_jwt_token") || "";
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Auth-Token": token };
}
// Login tokens last 7 days, but nothing renewed them except checkout. After
// that the app still LOOKED logged in while the server treated the person
// as a stranger: empty bell, "mark as read" silently failing, no live
// updates or beeps, riders' jobs vanishing on reload. Renew early instead.
export function tokenSecondsLeft(token: string): number | null {
  try {
    const part = token.split(".")[1];
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
    return typeof json.exp === "number" ? json.exp - Date.now() / 1000 : null;
  } catch {
    return null;
  }
}
let renewInFlight: Promise<"ok" | "renewed" | "expired" | "none"> | null = null;
/** Renews the login token if it has under 2 days left (or has expired). */
export function ensureFreshToken(force = false): Promise<"ok" | "renewed" | "expired" | "none"> {
  const token = localStorage.getItem("fd_jwt_token") || "";
  if (!token) return Promise.resolve("none");
  const left = tokenSecondsLeft(token);
  if (!force && left !== null && left > 2 * 86400) return Promise.resolve("ok");
  if (renewInFlight) return renewInFlight;
  renewInFlight = fetch("/api/auth/refresh-token", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  })
    .then(async (r) => {
      const d = await r.json().catch(() => ({}));
      if (r.ok && d?.token) {
        localStorage.setItem("fd_jwt_token", d.token);
        window.dispatchEvent(new Event("fd-token-renewed"));
        return "renewed" as const;
      }
      // 401/403 = too old, account gone or suspended: a real log-in is needed.
      return r.status === 401 || r.status === 403 ? ("expired" as const) : ("ok" as const);
    })
    .catch(() => "ok" as const) // offline: try again later
    .finally(() => { renewInFlight = null; });
  return renewInFlight;
}

function postJson(url: string, body: any, method = "POST") {
  const send = () => fetch(url, { method, headers: apiHeaders(), body: JSON.stringify(body) });
  return send()
    .then(async (r) => {
      if (r.status === 401 && (await ensureFreshToken(true)) === "renewed") r = await send();
      return r.ok;
    })
    .catch(() => false);
}

export interface CartItem {
  id: string;
  product: Product;
  quantity: number;
  selectedAddons?: Addon[];
}

interface DatabaseContextType {
  isInitialLoading: boolean;
  initialLoadError: string | null;
  retryInitialLoad: () => void;
  currentUser: User | null;
  currentVendor: Vendor | null;
  currentRider: Rider | null;
  users: User[];
  vendors: Vendor[];
  products: Product[];
  orders: Order[];
  riders: Rider[];
  cart: CartItem[];
  /** Re-download this account's orders (rider job board "Refresh"). */
  refreshOrders: () => Promise<boolean>;
  categories: Category[];
  addProductCategory: (category: Omit<Category, "id">) => void;
  updateProductCategory: (id: string, updates: Partial<Category>) => void;
  deleteProductCategory: (id: string) => void;

  // Homepage Dynamic Engine
  homepageSections: HomepageSection[];
  updateHomepageSections: (sections: HomepageSection[]) => void;
  collections: Collection[];
  updateCollections: (collections: Collection[]) => void;
  brandLogo: string;
  updateBrandLogo: (logoDataUrl: string) => void;
  heroBanner: HeroBannerConfig;
  updateHeroBanner: (config: HeroBannerConfig) => void;

  availableLocations: string[];
  updateAvailableLocations: (locations: string[]) => void;
  selectedLocation: string;
  setSelectedLocation: (location: string) => void;
  paymentGateways: PaymentGateway[];
  updatePaymentGateways: (gateways: PaymentGateway[]) => void;
  categoryServiceFees: Record<string, number>;
  updateCategoryServiceFee: (category: string, fee: number) => void;
  vendorCategories: VendorCategoryInfo[];
  addVendorCategory: (category: VendorCategoryInfo) => void;
  removeVendorCategory: (categoryId: string) => void;
  updateVendorCategory: (categoryId: string, updatedFields: Partial<Omit<VendorCategoryInfo, "id">>) => void;
  
  // Global Service & Delivery Fee settings
  globalServiceFeeType: "category" | "flat" | "percentage";
  globalServiceFeeValue: number;
  updateGlobalServiceFeeSettings: (type: "category" | "flat" | "percentage", value: number) => void;
  globalFreeDelivery: boolean;
  updateGlobalFreeDelivery: (isEnabled: boolean) => void;
  // Site-wide maintenance lock: when enabled, everyone except admin/employee/
  // super_admin sessions is shown a maintenance screen instead of the app.
  maintenanceMode: boolean;
  updateMaintenanceMode: (isEnabled: boolean) => void;
  maintenanceMessage: string;
  updateMaintenanceMessage: (message: string) => void;
  // Announcement popup shown to visitors -- content, frequency, and
  // audience all admin-configurable. No dedicated table: same
  // systemSettings key-value pattern as maintenanceMode/coverageGuideText
  // above. popupVersion bumps automatically on every save (never set
  // directly), so editing the message always reaches everyone again
  // regardless of what they'd previously dismissed.
  popupEnabled: boolean;
  popupMessage: string;
  popupImage: string;
  popupLinkUrl: string;
  popupLinkLabel: string;
  popupFrequency: "every_visit" | "first_visit" | "session" | "until_dismissed" | "every_n_days";
  popupFrequencyDays: number;
  popupAudience: string[];
  popupVersion: string;
  savePopupSettings: (settings: {
    enabled: boolean;
    message: string;
    image: string;
    linkUrl: string;
    linkLabel: string;
    frequency: "every_visit" | "first_visit" | "session" | "until_dismissed" | "every_n_days";
    frequencyDays: number;
    audience: string[];
  }) => Promise<{ success: boolean; error?: string }>;
  batchDeliverySystemEnabled: boolean;
  updateBatchDeliverySystemEnabled: (isEnabled: boolean) => void;
  batchDeliveryTimes: string[];
  updateBatchDeliveryTimes: (times: string[]) => void;
  batchCutoffMinutes: number;
  updateBatchCutoffMinutes: (minutes: number) => void;
  batchCategoryCutoffs: Record<string, number>;
  updateBatchCategoryCutoffs: (cutoffs: Record<string, number>) => void;
  batchExcludedZones: string[];
  updateBatchExcludedZones: (zones: string[]) => void;
  batchDiscountType: "free" | "flat" | "percentage";
  batchDiscountValue: number;
  updateBatchDiscount: (type: "free" | "flat" | "percentage", value: number) => void;
  getAvailableBatchSlots: (vendorId: string, deliveryAddress?: string) => { date: string; time: string; label: string }[];
  applyBatchDiscount: (normalDeliveryFee: number) => number;
  calculateServiceFee: (vendorId: string | undefined, subtotal: number) => number;
  calculateDeliveryFee: (vendorId: string | undefined, subtotal: number, deliveryAddress?: string, isReceiptPickup?: boolean) => number;
  currency: string;
  updateCurrency: (symbol: string) => void;
  
  // Platform & Rider Commissions
  platformCommissionRate: number;
  updatePlatformCommissionRate: (rate: number) => void;
  riderCommissionType: "flat" | "percentage";
  riderCommissionValue: number;
  updateRiderCommissionSettings: (type: "flat" | "percentage", value: number) => void;

  // VAT settings
  vatEnabled: boolean;
  vatRate: number;
  updateVatSettings: (enabled: boolean, rate: number) => void;

  // Max cart item limit
  maxCartItems: number;
  updateMaxCartItems: (limit: number) => void;

  // Surge Pricing Config
  surgeConfig: SystemSurgeConfig;
  updateSurgeConfig: (config: Partial<SystemSurgeConfig>) => void;

  // Legal & Contact Info
  legalContent: LegalContent;
  updateLegalContent: (content: Partial<LegalContent>) => void;
  contactInfo: ContactInfo;
  updateContactInfo: (info: Partial<ContactInfo>) => void;
  saveSystemSettings: () => Promise<void>;
  saveDeliveryZones: () => Promise<void>;

  // Employee Management
  employees: Employee[];
  myEmployeeProfile: Employee | null;
  addEmployee: (employee: Omit<Employee, "id" | "createdAt">) => Promise<{ success: boolean; error?: string; emailSent?: boolean; pinFallback?: string }>;
  createVendorDirectly: (data: { businessName: string; ownerName: string; cuisine?: string; email: string; phone: string; address?: string }) => Promise<{ success: boolean; error?: string; emailSent?: boolean; pinFallback?: string }>;
  updateEmployee: (id: string, updated: Partial<Employee>) => void;
  removeEmployee: (id: string) => void;
  
  // Auth Actions
  checkUser: (identifier: string) => Promise<{ exists: boolean; user?: User; error?: string }>;
  login: (email: string, pin: string, role: UserRole, preventStateUpdate?: boolean) => Promise<{ success: boolean; error?: string; user?: User; token?: string }>;
  finalizeLogin: (user: User, token: string, role: UserRole) => void;
  register: (name: string, email: string, phone: string, role: UserRole, gender?: string, extra?: { businessName?: string; cuisine?: string; vehicleType?: string; pin?: string }) => Promise<{ success: boolean; error?: string }>;
  logout: () => void;
  overrideUserRole: (role: UserRole) => void; // Development booster
  updateProfile: (name: string, phone: string, gender?: string, profileImage?: string) => Promise<{ success: boolean; error?: string }>;
  resetUserPin: (userId: string, newPin: string) => Promise<{ success: boolean; error?: string }>;
  switchRole: (role: UserRole) => void;
  applyForVendor: (businessName: string, cuisine: string, extra?: { businessRegNo?: string; foodPermitNo?: string; verificationDoc?: string }) => Promise<{ success: boolean; error?: string }>;
  applyForRider: (vehicleType: "bicycle" | "motorcycle" | "car", extra?: { licenseNo?: string; plateNo?: string; nationalIdNo?: string; verificationDoc?: string }) => Promise<{ success: boolean; error?: string }>;
  
  // Cart Actions
  addToCart: (product: Product, selectedAddons?: Addon[]) => void;
  removeFromCart: (cartItemId: string) => void;
  updateCartQuantity: (cartItemId: string, quantity: number) => void;
  clearCart: () => void;
  updateCartItemAddons: (cartItemId: string, newSelectedAddons: Addon[]) => void;
  
  // Checkout & Customer Actions
  placeOrder: (deliveryAddress: string, paymentMethod: string, deliveryPhone?: string, receiptImage?: string, options?: { orderType?: "receipt_pickup"; vendorId?: string; receiptImageOrQr?: string; receiptNote?: string; batchDate?: string; batchTime?: string; specialInstructions?: string; deliveryLat?: number; deliveryLng?: number; quotedFees?: { deliveryFee: number; serviceFee: number; tax: number } }) => Promise<{ success: boolean; orderId?: string; error?: string; priceChanged?: boolean }>;
  
  // Vendor Actions
  updateVendorOrder: (orderId: string, status: OrderStatus, extra?: { verifiedBy?: string; verifiedAt?: string; rejectedBy?: string; rejectedAt?: string; rejectionReason?: string }) => Promise<{ success: boolean; error?: string }>;
  resubmitOrderReceipt: (orderId: string, receiptDataUrl: string) => Promise<{ success: boolean; error?: string }>;
  addProduct: (product: Omit<Product, "id" | "createdAt">) => Promise<{ success: boolean; error?: string }>;
  updateProduct: (product: Product) => Promise<{ success: boolean; error?: string }>;
  deleteProduct: (productId: string) => Promise<{ success: boolean; error?: string }>;
  updateVendorProfile: (profile: Partial<Vendor>) => Promise<{ success: boolean; error?: string }>;
  
  // Rider Actions
  acceptDelivery: (orderId: string, riderId: string) => Promise<{ success: boolean; error?: string }>;
  updateDeliveryStatus: (orderId: string, status: OrderStatus) => Promise<{ success: boolean; error?: string }>;
  confirmDeliveryWithCode: (orderId: string, code: string, photoDataUrl: string) => Promise<{ success: boolean; error?: string; attemptsLeft?: number; locked?: boolean }>;
  getDeliveryCode: (orderId: string) => Promise<string | null>;
  mergeOrdersIntoContext: (incomingOrders: Order[]) => void;
  fetchFullOrders: () => Promise<{ success: boolean; error?: string }>;
  fetchMyOrders: () => Promise<{ success: boolean; error?: string }>;
  fetchDeliveredOrders: () => Promise<{ success: boolean; error?: string }>;
  fetchFullUsers: () => Promise<{ success: boolean; error?: string }>;
  reopenCancelledOrder: (orderId: string, reason: string) => Promise<{ success: boolean; error?: string }>;
  updateOrderPayoutStatus: (orderId: string, type: "rider" | "vendor", status: "pending" | "paid") => Promise<{ success: boolean; error?: string }>;
  updateRiderProfile: (profile: Partial<Rider>) => Promise<{ success: boolean; error?: string }>;
  
  // Admin Actions
  toggleVendorStatus: (vendorId: string, status: Vendor["status"], reason?: string) => Promise<void>;
  toggleRiderStatus: (riderId: string, status: Rider["status"], reason?: string) => Promise<void>;
  deleteUser: (userId: string) => Promise<{ success: boolean; error?: string }>;
  suspendUser: (userId: string, reason: string) => Promise<{ success: boolean; error?: string }>;
  reinstateUser: (userId: string) => Promise<{ success: boolean; error?: string }>;
  adminUpdateVendor: (vendorId: string, updatedFields: Partial<Vendor>) => Promise<{ success: boolean; error?: string }>;
  adminCreateOrder: (order: Order) => void;
  adminCreateUser: (name: string, email: string, phone: string, role: UserRole, extra?: { businessName?: string; cuisine?: string; vehicleType?: string; pin?: string; roles?: UserRole[] }) => Promise<{ success: boolean; error?: string }>;
  adminUpdateUser: (userId: string, fields: { name: string; email: string; phone: string; role: UserRole; pin?: string; roles?: UserRole[] }, extra?: { businessName?: string; cuisine?: string; vehicleType?: string }) => Promise<{ success: boolean; error?: string }>;
  adminUpdateUserRole: (userId: string, role: UserRole) => void;

  // Coverage Guide & Extreme Locations & Saved Addresses (Kwara coverage expansion)
  coverageGuideText: string;
  updateCoverageGuideText: (text: string) => void;
  extremeLocationTiers: ExtremeLocationTier[];
  updateExtremeLocationTiers: (tiers: ExtremeLocationTier[]) => void;
  extremeLocations: ExtremeLocation[];
  addExtremeLocation: (name: string, tierId: string) => Promise<{ success: boolean; error?: string }>;
  removeExtremeLocation: (id: string) => Promise<{ success: boolean; error?: string }>;
  updateExtremeLocations: (locations: ExtremeLocation[]) => void;
  savedAddresses: UserSavedAddress[];
  addSavedAddress: (streetAddress: string, district: string, landmarkNote: string, pin?: { lat: number; lng: number } | null) => void;
  removeSavedAddress: (id: string) => void;

  // Reviews System
  reviews: Review[];
  addReview: (vendorId: string, rating: number, comment: string) => Promise<{ success: boolean; error?: string }>;

  // Notifications System
  notifications: AppNotification[];
  addNotification: (userId: string, title: string, message: string, type: AppNotification["type"], relatedId?: string) => void;
  markNotificationAsRead: (notificationId: string) => void;
  markAllNotificationsAsRead: (userId: string) => void;
  clearAllNotifications: (userId: string) => void;
  deleteNotification: (notificationId: string) => void;

  // Wallet System Management
  walletTransactions: WalletTransaction[];
  getUserWalletBalance: (userId: string) => number;
  updateUserWalletBalance: (userId: string, amount: number, type: WalletTransaction["type"], note?: string) => void;
  walletFundingBankTransferEnabled: boolean;
  walletFundingMonnifyEnabled: boolean;
  walletFundingPaystackEnabled: boolean;
  updateWalletFundingModes: (bankTransfer: boolean, monnify: boolean, paystack: boolean) => void;
  requestWalletFunding: (userId: string, amount: number, gateway: "bank_transfer" | "monnify" | "paystack", reference?: string) => Promise<string>;
  approveWalletFunding: (transactionId: string) => void;
  declineWalletFunding: (transactionId: string) => void;
}

const DatabaseContext = createContext<DatabaseContextType | undefined>(undefined);

// Helper to generate UUIDs when needed (or simple unique string IDs)
const generateId = () => Math.random().toString(36).substring(2, 11);

const ensureSuperAdminsOnly = (usersList: User[]): User[] => {
  let updated = [...usersList];
  const superAdminEmails = ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"];

  // Ensure specified emails exist as super admins with PIN 9880
  superAdminEmails.forEach((email) => {
    const index = updated.findIndex(u => u.email.toLowerCase() === email.toLowerCase());
    if (index >= 0) {
      const existingRoles = updated[index].roles || [updated[index].role];
      const nextRoles = [...existingRoles];
      if (!nextRoles.includes("super_admin")) nextRoles.push("super_admin");
      if (!nextRoles.includes("admin")) nextRoles.push("admin");
      if (!nextRoles.includes("customer")) nextRoles.unshift("customer");
      
      updated[index] = {
        ...updated[index],
        role: "super_admin",
        roles: nextRoles,
        pin: updated[index].pin || "9880"
      };
    } else {
      const id = email.toLowerCase() === "azeezlukman122@gmail.com" 
        ? "super-admin-azeez" 
        : email.toLowerCase() === "omotayo111111@gmail.com"
        ? "super-admin-omotayo"
        : "super-admin-dev";
      updated.push({
        id,
        email: email.toLowerCase(),
        name: email.toLowerCase() === "azeezlukman122@gmail.com" 
          ? "Azeez Lukman" 
          : email.toLowerCase() === "omotayo111111@gmail.com"
          ? "Omotayo Admin"
          : "Developer Admin",
        phone: "+234 803 123 4567",
        role: "super_admin",
        roles: ["customer", "admin", "super_admin"],
        pin: "9880",
        createdAt: "2026-07-03T03:39:56-07:00"
      });
    }
  });

  return updated;
};



export const DatabaseProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Tracks whether the first real load from the database has completed,
  // and any error from it — so the UI can show an honest loading/retry
  // state instead of silently showing nothing, stale data, or fake demo
  // content while waiting.
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [initialLoadError, setInitialLoadError] = useState<string | null>(null);

  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = localStorage.getItem("fd_session_user");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  // These start blank and get correctly set once the real load from the
  // server completes and finds a match — not guessed from a potentially
  // stale cached vendors/riders list, which is exactly what could cause
  // one browser to show a different vendor/rider profile than another.
  const [currentVendor, setCurrentVendor] = useState<Vendor | null>(null);

  const [currentRider, setCurrentRider] = useState<Rider | null>(null);
  
  const [users, setUsers] = useState<User[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);

  // Homepage Dynamic Engine State
  const [homepageSections, setHomepageSections] = useState<HomepageSection[]>([]);

  const [collections, setCollections] = useState<Collection[]>([]);

  useEffect(() => {
  }, [homepageSections]);

  useEffect(() => {
  }, [collections]);

  const updateHomepageSections = (sections: HomepageSection[]) => {
    setHomepageSections(sections);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "homepageSections", value: JSON.stringify(sections) });
  };
  const updateCollections = (colls: Collection[]) => {
    setCollections(colls);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "collections", value: JSON.stringify(colls) });
  };

  // Uploadable brand logo (base64 data URL). Empty string = no logo
  // uploaded yet, in which case the app falls back to a styled letter or
  // food-themed default wherever it's used.
  const [brandLogo, setBrandLogo] = useState<string>("");

  const [heroBanner, setHeroBanner] = useState<HeroBannerConfig>({
    isEnabled: true,
    badgeText: "",
    title: "",
    description: "",
    backgroundColor: "#070329",
    image: "/images/hero.jpg"
  });

  useEffect(() => {
  }, [heroBanner]);

  const updateHeroBanner = (config: HeroBannerConfig) => {
    setHeroBanner(config);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "heroBanner", value: JSON.stringify(config) });
  };

  const [receiptPickupConfig, setReceiptPickupConfig] = useState<ReceiptPickupConfig>({
    isEnabled: true,
    flatServiceFee: 50
  });

  useEffect(() => {
  }, [receiptPickupConfig]);

  const updateReceiptPickupConfig = (config: ReceiptPickupConfig) => {
    setReceiptPickupConfig(config);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "receiptPickupConfig", value: JSON.stringify(config) });
  };

  const [riders, setRiders] = useState<Rider[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  // Keep a live copy of a logged-in customer's cart on the server so admin
  // can see what people are about to order (Admin > Active Carts).
  const cartSyncTimer = useRef<number | undefined>(undefined);
  const lastSyncedCart = useRef<string>("");
  const [reviews, setReviews] = useState<Review[]>([]);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const notificationsCreatedHere = useRef<Set<string>>(new Set());
  const notificationsReadHere = useRef<Set<string>>(new Set());
  const notificationsClearedHere = useRef<Set<string>>(new Set());

  useEffect(() => {
    try {
    } catch (e) {
      console.error(e);
    }
  }, [notifications]);

  const [userBalances, setUserBalances] = useState<Record<string, number>>({});

  const [walletTransactions, setWalletTransactions] = useState<WalletTransaction[]>([]);

  useEffect(() => {
    try {
      if (userBalances["cust-1"] !== undefined) {
        localStorage.setItem("fd_wallet_balance", String(userBalances["cust-1"]));
        window.dispatchEvent(new Event("wallet-balance-updated"));
      }
    } catch (e) {
      console.error(e);
    }
  }, [userBalances]);

  useEffect(() => {
    try {
    } catch (e) {
      console.error(e);
    }
  }, [walletTransactions]);

  const [availableLocations, setAvailableLocations] = useState<string[]>([]);

  // Coverage guide & extreme locations states
  const [coverageGuideText, setCoverageGuideText] = useState<string>("");

  const [extremeLocationTiers, setExtremeLocationTiers] = useState<ExtremeLocationTier[]>([]);

  const [extremeLocations, setExtremeLocations] = useState<ExtremeLocation[]>([]);

  const [savedAddresses, setSavedAddresses] = useState<UserSavedAddress[]>([]);
  const [selectedLocation, setSelectedLocation] = useState<string>(() => {
    try {
      const saved = localStorage.getItem("fd_selected_location");
      return saved ? JSON.parse(saved) : "";
    } catch {
      return "";
    }
  });

  const handleSetSelectedLocation = (loc: string) => {
    setSelectedLocation(loc);
    try {
      localStorage.setItem("fd_selected_location", JSON.stringify(loc));
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    if (availableLocations.length > 0 && !selectedLocation) {
      handleSetSelectedLocation(availableLocations[0]);
    }
  }, [availableLocations, selectedLocation]);

  const [walletFundingBankTransferEnabled, setWalletFundingBankTransferEnabled] = useState<boolean>(true);
  const [walletFundingMonnifyEnabled, setWalletFundingMonnifyEnabled] = useState<boolean>(true);
  const [walletFundingPaystackEnabled, setWalletFundingPaystackEnabled] = useState<boolean>(true);

  useEffect(() => {
    try {
      localStorage.setItem("fd_funding_bank_transfer", String(walletFundingBankTransferEnabled));
    } catch (e) {
      console.error(e);
    }
  }, [walletFundingBankTransferEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem("fd_funding_monnify", String(walletFundingMonnifyEnabled));
    } catch (e) {
      console.error(e);
    }
  }, [walletFundingMonnifyEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem("fd_funding_paystack", String(walletFundingPaystackEnabled));
    } catch (e) {
      console.error(e);
    }
  }, [walletFundingPaystackEnabled]);

  const [paymentGateways, setPaymentGateways] = useState<PaymentGateway[]>([]);
  const [categoryServiceFees, setCategoryServiceFees] = useState<Record<string, number>>({
    restaurant: 350,
    shop: 500,
    pharmacy: 200,
    groceries: 400,
  });
  const [vendorCategories, setVendorCategories] = useState<VendorCategoryInfo[]>([]);

  // Batch Delivery config -- admin-controlled schedule + discount + cutoffs
  // Platform-wide master switch. When off, no new batch selections are
  // offered or accepted -- but any order already placed with a batch
  // continues through the normal order pipeline untouched. Distinct from
  // vendor.batchDeliveryEnabled, which is a single vendor's own opt-out.
  const [batchDeliverySystemEnabled, setBatchDeliverySystemEnabled] = useState<boolean>(true);
  const [batchDeliveryTimes, setBatchDeliveryTimes] = useState<string[]>([]); // e.g. ["09:00","13:00","17:00"]
  const [batchCutoffMinutes, setBatchCutoffMinutes] = useState<number>(60); // platform-wide default lead time
  const [batchCategoryCutoffs, setBatchCategoryCutoffs] = useState<Record<string, number>>({}); // per vendor-category override
  const [batchExcludedZones, setBatchExcludedZones] = useState<string[]>([]); // zones where batching isn't offered
  const [batchDiscountType, setBatchDiscountType] = useState<"free" | "flat" | "percentage">("free");
  const [batchDiscountValue, setBatchDiscountValue] = useState<number>(0); // used only when type is flat/percentage
  
  const [globalServiceFeeType, setGlobalServiceFeeType] = useState<"category" | "flat" | "percentage">("category");
  const [globalServiceFeeValue, setGlobalServiceFeeValue] = useState<number>(0);
  const [globalFreeDelivery, setGlobalFreeDelivery] = useState<boolean>(false);
  const [maintenanceMode, setMaintenanceMode] = useState<boolean>(false);
  const [maintenanceMessage, setMaintenanceMessage] = useState<string>("We're currently performing scheduled maintenance. Please check back shortly.");
  const [popupEnabled, setPopupEnabled] = useState<boolean>(false);
  const [popupMessage, setPopupMessage] = useState<string>("");
  const [popupImage, setPopupImage] = useState<string>("");
  const [popupLinkUrl, setPopupLinkUrl] = useState<string>("");
  const [popupLinkLabel, setPopupLinkLabel] = useState<string>("");
  const [popupFrequency, setPopupFrequency] = useState<"every_visit" | "first_visit" | "session" | "until_dismissed" | "every_n_days">("until_dismissed");
  const [popupFrequencyDays, setPopupFrequencyDays] = useState<number>(7);
  const [popupAudience, setPopupAudience] = useState<string[]>(["customer"]);
  const [popupVersion, setPopupVersion] = useState<string>("0");
  const [surgeConfig, setSurgeConfig] = useState<SystemSurgeConfig>({
    isSurgeActive: false,
    surgeFee: 0,
    isRainActive: false,
    rainFee: 0,
    isNightActive: false,
    nightFee: 0,
    nightStartTime: "22:00",
    nightEndTime: "06:00"
  });
  const [legalContent, setLegalContent] = useState<LegalContent>({
    terms: "",
    privacy: "",
    cookies: "",
    refund: ""
  });
  const [contactInfo, setContactInfo] = useState<ContactInfo>({
    address: "",
    phone: "",
    email: "",
    facebook: "",
    twitter: "",
    instagram: ""
  });
  const [employees, setEmployees] = useState<Employee[]>([]);
  // An employee's own permissions/department -- populated even though the
  // full `employees` list above stays empty for their own session
  // (that list is admin-only, so no employee can see everyone else's
  // data). This is the one, safe way an employee's own session can know
  // its own access level.
  const [myEmployeeProfile, setMyEmployeeProfile] = useState<Employee | null>(null);
  const [currency, setCurrency] = useState<string>("₦");
  
  const [platformCommissionRate, setPlatformCommissionRate] = useState<number>(15);
  const [riderCommissionType, setRiderCommissionType] = useState<"flat" | "percentage">("flat");
  const [riderCommissionValue, setRiderCommissionValue] = useState<number>(150);
  
  const [vatEnabled, setVatEnabled] = useState<boolean>(true);
  const [vatRate, setVatRate] = useState<number>(7.5);
  const [maxCartItems, setMaxCartItems] = useState<number>(12);
  
  const [categories, setCategories] = useState<Category[]>([]);

  const addProductCategory = (category: Omit<Category, "id">) => {
    const newCategory: Category = { ...category, id: `cat-${Date.now()}` };
    const updated = [...categories, newCategory];
    setCategories(updated);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "productCategories", value: JSON.stringify(updated) });
  };

  const updateProductCategory = (id: string, updates: Partial<Category>) => {
    const updated = categories.map(c => c.id === id ? { ...c, ...updates } : c);
    setCategories(updated);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "productCategories", value: JSON.stringify(updated) });
  };

  const deleteProductCategory = (id: string) => {
    const updated = categories.filter(c => c.id !== id);
    setCategories(updated);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "productCategories", value: JSON.stringify(updated) });
  };

  // Tracks the last known "has anything changed?" version so the 15-second
  // poll can skip re-downloading the full dataset when nothing changed.
  const lastKnownDataVersionRef = useRef<string | null>(null);

  // Load initial data from Cloud SQL or fallback to Local Storage / Seeds
  useEffect(() => {
    const loadFromCloudSQL = async () => {
      try {
        setInitialLoadError(null);
        const renewal = await ensureFreshToken();
        if (renewal === "expired" && localStorage.getItem("fd_session_user")) {
          localStorage.removeItem("fd_jwt_token");
          localStorage.removeItem("fd_session_user");
          window.location.href = "/login?sessionExpired=1";
          return;
        }
        const token = localStorage.getItem("fd_jwt_token");
        const headers: any = {};
        if (token) {
          headers["Authorization"] = `Bearer ${token}`;
          headers["X-Auth-Token"] = token;
        }
        // Previously this had no timeout at all -- a hung or very slow
        // request meant the loading spinner could sit indefinitely with
        // no feedback and no way to recover short of manually reloading.
        // This caps it at 20 seconds and fails into the existing
        // error/retry banner instead.
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 20000);
        let res: Response;
        try {
          res = await fetch("/api/sync/load", { headers, signal: controller.signal });
        } finally {
          clearTimeout(timeoutId);
        }
        if (!res.ok) throw new Error("Backend load failed");
        const data = await res.json();

        // The server couldn't use our token (expired/invalid): renew it and
        // load again, rather than show a logged-out view (empty bell, no
        // rider jobs) while the app still looks logged in.
        if (data?.sessionExpired && !(window as any).__fdRetriedLoad) {
          (window as any).__fdRetriedLoad = true;
          const r2 = await ensureFreshToken(true);
          if (r2 === "renewed") { (window as any).__fdRetriedLoad = false; return loadFromCloudSQL(); }
          if (r2 === "expired" && localStorage.getItem("fd_session_user")) {
            localStorage.removeItem("fd_jwt_token");
            localStorage.removeItem("fd_session_user");
            window.location.href = "/login?sessionExpired=1";
            return;
          }
        }

        // Keep the lightweight version-poll in sync with whatever we just
        // fully loaded, so the next 15s check doesn't immediately think
        // something changed and redundantly re-fetch everything again.
        if (data.systemSettings?.dataVersion) {
          lastKnownDataVersionRef.current = data.systemSettings.dataVersion;
        }

        // IMPORTANT: `users` is deliberately empty/short for anonymous visitors
        // and ordinary logged-in customers (privacy — they only ever receive
        // their own record, if any). It says nothing about whether vendors,
        // products, orders, or settings came back correctly. `vendors` is the
        // one field the backend always returns in full for everyone, logged
        // in or not — so it's the right signal for "did this request actually
        // succeed," instead of previously requiring `users.length > 0`, which
        // silently discarded perfectly good data for every guest visitor.
        if (data && Array.isArray(data.vendors)) {
          // Found data in Cloud SQL! Let's load it and synchronize local states.
          // Trust the server's data directly. No seed merging, no
          // injecting hardcoded demo content, no pushing fake data back
          // into the real database when a list happens to be empty. If a
          // field is genuinely empty, it's empty -- that's the truth.
          setUsers(data.users || []);
          setVendors(data.vendors || []);
          setProducts(data.products || []);
          setRiders(data.riders || []);
          const sortedOrders = [...(data.orders || [])].sort(
            (a: any, b: any) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
          );
          // Admins get no orders in this load (their pages fetch their own).
          // Replacing the list with that empty one wiped the admin Orders
          // page every minute -> "Order not found" until a refresh.
          // For admins, data.orders holds only their rider jobs (if they are
          // also a rider) -- merge those in, never replace the admin list.
          if (!data.ordersOmitted) setOrders(sortedOrders);
          else if (sortedOrders.length > 0) mergeOrdersIntoContext(sortedOrders);
          setPaymentGateways(data.paymentGateways || []);

          if (data.savedAddresses) {
            setSavedAddresses(data.savedAddresses);
          }

          setExtremeLocationTiers(data.extremeLocationTiers || []);
          setExtremeLocations(data.extremeLocations || []);
          setEmployees(data.employees || []);
          setMyEmployeeProfile(data.myEmployeeProfile || null);
          setReviews(data.reviews || []);

          // Notifications were saved on the server but never loaded back,
          // so the bell emptied on every reload / new visit.
          if (Array.isArray(data.notifications)) {
            const readAnn = loadIdSet(ANNOUNCEMENT_READ_KEY);
            const hiddenAnn = loadIdSet(ANNOUNCEMENT_HIDDEN_KEY);
            const loaded: AppNotification[] = data.notifications
              .filter((n: any) => !(n.userId === "all" && hiddenAnn.has(n.id)))
              .map((n: any) => (n.userId === "all" && readAnn.has(n.id) ? { ...n, read: true } : n))
              .sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
            loaded.forEach((n) => notificationsCreatedHere.current.add(n.id));
            // This reload can be older than what the person just did, so
            // keep their recent reads/clears and any just-arrived ones
            // instead of letting the server's copy undo them.
            const readHere = notificationsReadHere.current;
            const clearedHere = notificationsClearedHere.current;
            setNotifications(prev => {
              const fromServer = loaded
                .filter(n => !clearedHere.has(n.id))
                .map(n => (readHere.has(n.id) ? { ...n, read: true } : n));
              const ids = new Set(fromServer.map(n => n.id));
              const recentCutoff = Date.now() - 5 * 60 * 1000;
              const keepLocal = prev.filter(n => !ids.has(n.id) && !clearedHere.has(n.id) && new Date(n.createdAt).getTime() > recentCutoff);
              return [...keepLocal, ...fromServer].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
            });
          }

          if (data.systemSettings) {
            if (data.systemSettings.platformCommissionRate) setPlatformCommissionRate(Number(data.systemSettings.platformCommissionRate));
            if (data.systemSettings.riderCommissionType) setRiderCommissionType(data.systemSettings.riderCommissionType as any);
            if (data.systemSettings.riderCommissionValue) setRiderCommissionValue(Number(data.systemSettings.riderCommissionValue));
            if (data.systemSettings.vatEnabled) setVatEnabled(data.systemSettings.vatEnabled === "true");
            if (data.systemSettings.vatRate) setVatRate(Number(data.systemSettings.vatRate));
            if (data.systemSettings.maxCartItems) setMaxCartItems(Number(data.systemSettings.maxCartItems));
            if (data.systemSettings.walletFundingBankTransferEnabled) setWalletFundingBankTransferEnabled(data.systemSettings.walletFundingBankTransferEnabled === "true");
            if (data.systemSettings.walletFundingMonnifyEnabled) setWalletFundingMonnifyEnabled(data.systemSettings.walletFundingMonnifyEnabled === "true");
            if (data.systemSettings.walletFundingPaystackEnabled) setWalletFundingPaystackEnabled(data.systemSettings.walletFundingPaystackEnabled === "true");
            if (data.systemSettings.contactInfo) {
              try { setContactInfo(JSON.parse(data.systemSettings.contactInfo)); } catch(e){}
            }
            if (data.systemSettings.legalContent) {
              try { setLegalContent(JSON.parse(data.systemSettings.legalContent)); } catch(e){}
            }
            if (data.systemSettings.currency) setCurrency(data.systemSettings.currency);
            if (data.systemSettings.coverageGuideText) setCoverageGuideText(data.systemSettings.coverageGuideText);
            if (data.systemSettings.globalServiceFeeType) setGlobalServiceFeeType(data.systemSettings.globalServiceFeeType as any);
            if (data.systemSettings.globalServiceFeeValue) setGlobalServiceFeeValue(Number(data.systemSettings.globalServiceFeeValue));
            if (data.systemSettings.globalFreeDelivery) setGlobalFreeDelivery(data.systemSettings.globalFreeDelivery === "true");
            if (data.systemSettings.maintenanceMode) setMaintenanceMode(data.systemSettings.maintenanceMode === "true");
            if (data.systemSettings.maintenanceMessage) setMaintenanceMessage(data.systemSettings.maintenanceMessage);
            if (data.systemSettings.popupEnabled) setPopupEnabled(data.systemSettings.popupEnabled === "true");
            if (data.systemSettings.popupMessage) setPopupMessage(data.systemSettings.popupMessage);
            if (data.systemSettings.popupImage) setPopupImage(data.systemSettings.popupImage);
            if (data.systemSettings.popupLinkUrl) setPopupLinkUrl(data.systemSettings.popupLinkUrl);
            if (data.systemSettings.popupLinkLabel) setPopupLinkLabel(data.systemSettings.popupLinkLabel);
            if (data.systemSettings.popupFrequency) setPopupFrequency(data.systemSettings.popupFrequency);
            if (data.systemSettings.popupFrequencyDays) setPopupFrequencyDays(Number(data.systemSettings.popupFrequencyDays) || 7);
            if (data.systemSettings.popupAudience) {
              try { setPopupAudience(JSON.parse(data.systemSettings.popupAudience)); } catch {}
            }
            if (data.systemSettings.popupVersion) setPopupVersion(data.systemSettings.popupVersion);
            if (data.systemSettings.batchDeliverySystemEnabled) setBatchDeliverySystemEnabled(data.systemSettings.batchDeliverySystemEnabled === "true");
            if (data.systemSettings.batchDeliveryTimes) {
              try { setBatchDeliveryTimes(JSON.parse(data.systemSettings.batchDeliveryTimes)); } catch(e){}
            }
            if (data.systemSettings.batchCutoffMinutes) setBatchCutoffMinutes(Number(data.systemSettings.batchCutoffMinutes));
            if (data.systemSettings.batchCategoryCutoffs) {
              try { setBatchCategoryCutoffs(JSON.parse(data.systemSettings.batchCategoryCutoffs)); } catch(e){}
            }
            if (data.systemSettings.batchExcludedZones) {
              try { setBatchExcludedZones(JSON.parse(data.systemSettings.batchExcludedZones)); } catch(e){}
            }
            if (data.systemSettings.batchDiscountType) setBatchDiscountType(data.systemSettings.batchDiscountType as any);
            if (data.systemSettings.batchDiscountValue) setBatchDiscountValue(Number(data.systemSettings.batchDiscountValue));
            if (data.systemSettings.surgeConfig) {
              try { setSurgeConfig(JSON.parse(data.systemSettings.surgeConfig)); } catch(e){}
            }
            if (data.systemSettings.receiptPickupConfig) {
              try {
                const parsed = JSON.parse(data.systemSettings.receiptPickupConfig);
                if (parsed) setReceiptPickupConfig(parsed);
              } catch(e){}
            }
            if (data.systemSettings.brandLogo) {
              setBrandLogo(data.systemSettings.brandLogo);
              // Cached purely so the loading screen (which renders before
              // this data exists) can show the last-known logo on the
              // *next* load instead of a generic fallback. Cosmetic only —
              // never used as a source of truth anywhere else.
              try { localStorage.setItem("fd_cached_brand_logo", data.systemSettings.brandLogo); } catch {}
            }
            if (data.systemSettings.heroBanner) {
              try {
                const parsed = JSON.parse(data.systemSettings.heroBanner);
                setHeroBanner(parsed);
              } catch(e){}
            }
            if (data.systemSettings.homepageSections) {
              try {
                const parsed = JSON.parse(data.systemSettings.homepageSections);
                setHomepageSections(parsed);
              } catch(e){}
            }
            if (data.systemSettings.collections) {
              try {
                const parsed = JSON.parse(data.systemSettings.collections);
                setCollections(parsed);
              } catch(e){}
            }
            if (data.systemSettings.availableLocations) {
              try { setAvailableLocations(JSON.parse(data.systemSettings.availableLocations)); } catch(e){}
            }
            if (data.systemSettings.vendorCategories) {
              try { setVendorCategories(JSON.parse(data.systemSettings.vendorCategories)); } catch(e){}
            }
            if (data.systemSettings.productCategories) {
              try { setCategories(JSON.parse(data.systemSettings.productCategories)); } catch(e){}
            }
            if (data.systemSettings.categoryServiceFees) {
              try { setCategoryServiceFees(JSON.parse(data.systemSettings.categoryServiceFees)); } catch(e){}
            }
          }

          // Restore session or auto-login
          const savedSession = localStorage.getItem("fd_session_user");
          if (savedSession) {
            const u = JSON.parse(savedSession);
            const latestDbUser = data.users.find((user: any) => user.id === u.id || user.email.toLowerCase() === u.email.toLowerCase());
            let activeUser = u;
            if (latestDbUser) {
              const authorizedRoles = latestDbUser.roles || [latestDbUser.role];
              
              // Dynamically inject derived roles based on vendor/rider status
              const hasApprovedVendor = data.vendors?.some((v: any) => v.userId === latestDbUser.id && v.status === "approved");
              const hasApprovedRider = data.riders?.some((r: any) => r.userId === latestDbUser.id && r.status === "approved");
              
              if (hasApprovedVendor && !authorizedRoles.includes("vendor")) authorizedRoles.push("vendor");
              if (hasApprovedRider && !authorizedRoles.includes("rider")) authorizedRoles.push("rider");

              const activeRole = authorizedRoles.includes(u.role) ? u.role : (latestDbUser.role || "customer");
              activeUser = {
                ...latestDbUser,
                role: activeRole,
                roles: authorizedRoles
              };
              localStorage.setItem("fd_session_user", JSON.stringify(activeUser));
            }
            setCurrentUser(activeUser);
            if (activeUser.role === "vendor") {
              const v = data.vendors.find((vendor: any) => vendor.userId === activeUser.id);
              setCurrentVendor(v || null);
            } else if (activeUser.role === "rider") {
              const r = data.riders.find((rider: any) => rider.userId === activeUser.id);
              setCurrentRider(r || null);
            }
          } else {
            setCurrentUser(null);
          }
          return;
        }
      } catch (err) {
        console.error("[loadFromCloudSQL] Load failed:", err);
        setInitialLoadError("Could not load data. Please check your connection and try again.");
      } finally {
        setIsInitialLoading(false);
      }

    };

    loadFromCloudSQL();

    const handleSyncEvent = () => loadFromCloudSQL();
    window.addEventListener("sync_update_event", handleSyncEvent);

    // Lightweight polling every 15 seconds: check a tiny "has anything
    // changed?" version string instead of re-downloading the entire dataset
    // every tick. Only fetch the full dataset when the version actually
    // differs from what we last saw. This was previously calling
    // loadFromCloudSQL() (the full dataset) unconditionally every 15 seconds
    // on every open tab, which was the confirmed cause of excessive
    // Supabase egress usage.
    const checkForUpdates = async () => {
      try {
        const res = await fetch("/api/sync/version");
        if (!res.ok) return;
        const data = await res.json();
        if (data.version && data.version !== lastKnownDataVersionRef.current) {
          lastKnownDataVersionRef.current = data.version;
          loadFromCloudSQL();
        }
      } catch (e) {
        // Silent — a failed version check just means we skip this tick;
        // the next successful one will catch up. Not worth logging noise
        // for every transient network blip.
      }
    };

    const interval = setInterval(checkForUpdates, 60000);

    return () => {
      clearInterval(interval);
      window.removeEventListener("sync_update_event", handleSyncEvent);
    };
  }, []);

  // Automatically synchronize currentUser's roles if they have approved vendor/rider profiles or if their roles changed in the main users list.
  useEffect(() => {
    if (!currentUser) return;
    
    // Find the latest user record in the active users list
    const latestDbUser = users.find(u => u.id === currentUser.id);
    const myVendor = vendors.find(v => v.userId === currentUser.id);
    const myRider = riders.find(r => r.userId === currentUser.id);
    
    // Determine what roles the user should have
    const baseRoles = latestDbUser ? (latestDbUser.roles || [latestDbUser.role]) : (currentUser.roles || [currentUser.role]);
    const unionRoles = Array.from(new Set([...baseRoles, ...(currentUser.roles || [])]));
    const updatedRoles = [...unionRoles];
    
    if (myVendor && myVendor.status === "approved" && !updatedRoles.includes("vendor")) {
      updatedRoles.push("vendor");
    }
    if (myRider && myRider.status === "approved" && !updatedRoles.includes("rider")) {
      updatedRoles.push("rider");
    }
    
    // Also, if latestDbUser is different in core profile fields (name, phone, pin, roles)
    // To safely check for role changes regardless of order:
    const rolesChanged = currentUser.roles?.length !== updatedRoles.length || 
                         !(currentUser.roles || []).every(r => updatedRoles.includes(r));
    const nameChanged = latestDbUser && currentUser.name !== latestDbUser.name;
    const phoneChanged = latestDbUser && currentUser.phone !== latestDbUser.phone;
    const pinChanged = latestDbUser && currentUser.pin !== latestDbUser.pin;
    
    if (rolesChanged || nameChanged || phoneChanged || pinChanged) {
      const updatedUser = {
        ...currentUser,
        name: latestDbUser ? latestDbUser.name : currentUser.name,
        phone: latestDbUser ? latestDbUser.phone : currentUser.phone,
        pin: latestDbUser ? latestDbUser.pin : currentUser.pin,
        roles: updatedRoles
      };
      
      setCurrentUser(updatedUser);
      localStorage.setItem("fd_session_user", JSON.stringify(updatedUser));
      
      // Keep the users list in sync as well -- this only ever needs to
      // update this one user's own entry, using data already confirmed
      // from the server (latestDbUser), so a full bulk replace (and the
      // remote sync that came with it) was never actually necessary
      // here. Previously this ran on every 60s update check for every
      // logged-in person and replaced the ENTIRE local users list with
      // whatever was in memory at that moment -- if that happened to be
      // incomplete (now common, since different pages load different
      // partial slices independently), every other user would silently
      // vanish from the UI until the next full reload brought them back.
      if (latestDbUser) {
        const updatedDbUser = { ...latestDbUser, roles: updatedRoles };
        if (JSON.stringify(latestDbUser.roles) !== JSON.stringify(updatedRoles)) {
          setUsers(prev => {
            const exists = prev.some(u => u.id === updatedDbUser.id);
            return exists ? prev.map(u => (u.id === updatedDbUser.id ? updatedDbUser : u)) : [...prev, updatedDbUser];
          });
        }
      }
    }
  }, [currentUser, users, vendors, riders]);

  const updateAvailableLocations = (locations: string[]) => {
    setAvailableLocations(locations);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "availableLocations", value: JSON.stringify(locations) });
  };

  const updateCoverageGuideText = (text: string) => {
    setCoverageGuideText(text);
    // Persisted immediately here (not deferred to the bulk "Save Global
    // Settings" button) -- this is its own dedicated "Save Coverage Guide"
    // button elsewhere, so it needs to actually reach the server the
    // moment it's clicked. The value is passed directly rather than read
    // back from state, since state set above hasn't committed yet within
    // this same function call -- reading it back here would still see the
    // OLD value and silently persist that instead of what was just typed.
    syncSave("SYSTEM_SETTING_UPSERT", { key: "coverageGuideText", value: text });
  };

  const updateExtremeLocationTiers = (tiers: ExtremeLocationTier[]) => {
    setExtremeLocationTiers(tiers);
    syncSave("EXTREME_LOCATION_TIERS_BULK", tiers);
  };

  const addExtremeLocation = async (name: string, tierId: string): Promise<{ success: boolean; error?: string }> => {
    const newLoc: ExtremeLocation = { id: "ex-" + generateId(), name, tierId };

    // Individual EXTREME_LOCATION_UPSERT — not EXTREME_LOCATIONS_BULK, which
    // replaces the entire table with whatever's in local state. If local
    // state ever had stale/zombie entries (from any prior sync issue),
    // using bulk here would silently resurrect them into the database
    // every time a single new location was added.
    const result = await syncSave("EXTREME_LOCATION_UPSERT", newLoc);
    if (!result?.success) {
      console.error("[addExtremeLocation] Failed to add location:", result?.error);
      return { success: false, error: result?.error || "Failed to add the location. Please check your connection and try again." };
    }

    const updated = [...extremeLocations, newLoc];
    setExtremeLocations(updated);
    return { success: true };
  };

  const removeExtremeLocation = async (id: string): Promise<{ success: boolean; error?: string }> => {
    const result = await syncSave("EXTREME_LOCATION_DELETE", { id });
    if (!result?.success) {
      console.error("[removeExtremeLocation] Failed to delete location:", result?.error);
      return { success: false, error: result?.error || "Failed to delete the location. Please check your connection and try again." };
    }
    const updated = extremeLocations.filter(item => item.id !== id);
    setExtremeLocations(updated);
    return { success: true };
  };

  const updateExtremeLocations = (locations: ExtremeLocation[]) => {
    setExtremeLocations(locations);
    syncSave("EXTREME_LOCATIONS_BULK", locations);
  };

  const addSavedAddress = (streetAddress: string, district: string, landmarkNote: string, pin?: { lat: number; lng: number } | null) => {
    if (!currentUser) return;
    const newAddress: UserSavedAddress = {
      id: "sa-" + generateId(),
      userId: currentUser.id,
      streetAddress,
      district,
      landmarkNote,
      ...(pin ? { latitude: pin.lat, longitude: pin.lng } : {}),
    };
    const updated = [...savedAddresses, newAddress];
    setSavedAddresses(updated);
    // Saves just this one address (the old bulk save re-sent every address).
    syncSave("USER_SAVED_ADDRESS_UPSERT", newAddress);
  };

  const removeSavedAddress = (id: string) => {
    const updated = savedAddresses.filter(item => item.id !== id);
    setSavedAddresses(updated);
    syncSave("USER_SAVED_ADDRESS_DELETE", { id });
  };

  const updatePaymentGateways = (gateways: PaymentGateway[]) => {
    setPaymentGateways(gateways);
    syncSave("PAYMENT_GATEWAYS_BULK", gateways);
  };

  const updateCategoryServiceFee = (category: string, fee: number) => {
    const updated = { ...categoryServiceFees, [category]: fee };
    setCategoryServiceFees(updated);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "categoryServiceFees", value: JSON.stringify(updated) });
  };

  const addVendorCategory = (newCat: VendorCategoryInfo) => {
    const updatedCats = [...vendorCategories, newCat];
    setVendorCategories(updatedCats);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "vendorCategories", value: JSON.stringify(updatedCats) });

    if (categoryServiceFees[newCat.id] === undefined) {
      const updatedFees = { ...categoryServiceFees, [newCat.id]: 300 };
      setCategoryServiceFees(updatedFees);
      syncSave("SYSTEM_SETTING_UPSERT", { key: "categoryServiceFees", value: JSON.stringify(updatedFees) });
    }
  };

  const removeVendorCategory = (catId: string) => {
    const updatedCats = vendorCategories.filter(c => c.id !== catId);
    setVendorCategories(updatedCats);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "vendorCategories", value: JSON.stringify(updatedCats) });

    const updatedFees = { ...categoryServiceFees };
    delete updatedFees[catId];
    setCategoryServiceFees(updatedFees);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "categoryServiceFees", value: JSON.stringify(updatedFees) });
  };

  const updateVendorCategory = (catId: string, updatedFields: Partial<Omit<VendorCategoryInfo, "id">>) => {
    const updatedCats = vendorCategories.map(c => c.id === catId ? { ...c, ...updatedFields } : c);
    setVendorCategories(updatedCats);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "vendorCategories", value: JSON.stringify(updatedCats) });
  };

  const updateGlobalServiceFeeSettings = (type: "category" | "flat" | "percentage", value: number) => {
    setGlobalServiceFeeType(type);
    setGlobalServiceFeeValue(value);
    localStorage.setItem("fd_global_service_fee_type", type);
    localStorage.setItem("fd_global_service_fee_value", String(value));
  };

  const updateGlobalFreeDelivery = (isEnabled: boolean) => {
    setGlobalFreeDelivery(isEnabled);
    localStorage.setItem("fd_global_free_delivery", String(isEnabled));
  };

  const updateMaintenanceMode = (isEnabled: boolean) => {
    setMaintenanceMode(isEnabled);
  };

  const updateMaintenanceMessage = (message: string) => {
    setMaintenanceMessage(message);
  };

  // Persists all popup fields together in one call, using the exact
  // values passed in rather than reading back local state -- state set
  // just before calling this wouldn't have committed yet within the same
  // function, so reading it back here would still see the OLD values and
  // silently save those instead (the same bug just fixed on the Coverage
  // Guide). popupVersion is computed fresh here every time, never passed
  // in or set directly elsewhere, so any saved change automatically
  // reaches everyone again regardless of what they'd previously dismissed.
  const savePopupSettings = async (settings: {
    enabled: boolean;
    message: string;
    image: string;
    linkUrl: string;
    linkLabel: string;
    frequency: "every_visit" | "first_visit" | "session" | "until_dismissed" | "every_n_days";
    frequencyDays: number;
    audience: string[];
  }): Promise<{ success: boolean; error?: string }> => {
    const newVersion = Date.now().toString();
    setPopupEnabled(settings.enabled);
    setPopupMessage(settings.message);
    setPopupImage(settings.image);
    setPopupLinkUrl(settings.linkUrl);
    setPopupLinkLabel(settings.linkLabel);
    setPopupFrequency(settings.frequency);
    setPopupFrequencyDays(settings.frequencyDays);
    setPopupAudience(settings.audience);
    setPopupVersion(newVersion);

    const result = await syncSave("SYSTEM_SETTINGS_BULK", [
      { key: "popupEnabled", value: String(settings.enabled) },
      { key: "popupMessage", value: settings.message },
      { key: "popupImage", value: settings.image },
      { key: "popupLinkUrl", value: settings.linkUrl },
      { key: "popupLinkLabel", value: settings.linkLabel },
      { key: "popupFrequency", value: settings.frequency },
      { key: "popupFrequencyDays", value: String(settings.frequencyDays) },
      { key: "popupAudience", value: JSON.stringify(settings.audience) },
      { key: "popupVersion", value: newVersion },
    ]);
    if (!result?.success) {
      return { success: false, error: result?.error || "Failed to save the announcement popup." };
    }
    return { success: true };
  };

  const updateBrandLogo = (logoDataUrl: string) => {
    setBrandLogo(logoDataUrl);
    try {
      if (logoDataUrl) {
        localStorage.setItem("fd_cached_brand_logo", logoDataUrl);
      } else {
        localStorage.removeItem("fd_cached_brand_logo");
      }
    } catch {}
    syncSave("SYSTEM_SETTING_UPSERT", { key: "brandLogo", value: logoDataUrl });
  };

  const updateBatchDeliverySystemEnabled = (isEnabled: boolean) => {
    setBatchDeliverySystemEnabled(isEnabled);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchDeliverySystemEnabled", value: String(isEnabled) });
  };

  const updateBatchDeliveryTimes = (times: string[]) => {
    setBatchDeliveryTimes(times);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchDeliveryTimes", value: JSON.stringify(times) });
  };

  const updateBatchCutoffMinutes = (minutes: number) => {
    setBatchCutoffMinutes(minutes);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchCutoffMinutes", value: String(minutes) });
  };

  const updateBatchCategoryCutoffs = (cutoffs: Record<string, number>) => {
    setBatchCategoryCutoffs(cutoffs);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchCategoryCutoffs", value: JSON.stringify(cutoffs) });
  };

  const updateBatchExcludedZones = (zones: string[]) => {
    setBatchExcludedZones(zones);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchExcludedZones", value: JSON.stringify(zones) });
  };

  const updateBatchDiscount = (type: "free" | "flat" | "percentage", value: number) => {
    setBatchDiscountType(type);
    setBatchDiscountValue(value);
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchDiscountType", value: type });
    syncSave("SYSTEM_SETTING_UPSERT", { key: "batchDiscountValue", value: String(value) });
  };

  const updateSurgeConfig = (config: Partial<SystemSurgeConfig>) => {
    setSurgeConfig(prev => {
      const updated = { ...prev, ...config };
      return updated;
    });
  };

  const updateLegalContent = (content: Partial<LegalContent>) => {
    setLegalContent(prev => {
      const updated = { ...prev, ...content };
      return updated;
    });
  };

  const updateContactInfo = (info: Partial<ContactInfo>) => {
    setContactInfo(prev => {
      const updated = { ...prev, ...info };
      return updated;
    });
  };

  const saveSystemSettings = async () => {
    const payload = [
      { key: "platformCommissionRate", value: String(platformCommissionRate) },
      { key: "riderCommissionType", value: riderCommissionType },
      { key: "riderCommissionValue", value: String(riderCommissionValue) },
      { key: "vatEnabled", value: String(vatEnabled) },
      { key: "vatRate", value: String(vatRate) },
      { key: "maxCartItems", value: String(maxCartItems) },
      { key: "walletFundingBankTransferEnabled", value: String(walletFundingBankTransferEnabled) },
      { key: "walletFundingMonnifyEnabled", value: String(walletFundingMonnifyEnabled) },
      { key: "walletFundingPaystackEnabled", value: String(walletFundingPaystackEnabled) },
      { key: "contactInfo", value: JSON.stringify(contactInfo) },
      { key: "legalContent", value: JSON.stringify(legalContent) },
      { key: "currency", value: currency },
      { key: "coverageGuideText", value: coverageGuideText },
      { key: "globalServiceFeeType", value: globalServiceFeeType },
      { key: "globalServiceFeeValue", value: String(globalServiceFeeValue) },
      { key: "globalFreeDelivery", value: String(globalFreeDelivery) },
      { key: "maintenanceMode", value: String(maintenanceMode) },
      { key: "maintenanceMessage", value: maintenanceMessage },
      { key: "surgeConfig", value: JSON.stringify(surgeConfig) },
      { key: "receiptPickupConfig", value: JSON.stringify(receiptPickupConfig) },
      { key: "categoryServiceFees", value: JSON.stringify(categoryServiceFees) }
    ];
    await syncSave("SYSTEM_SETTINGS_BULK", payload);
  };

  const saveDeliveryZones = async () => {
    await syncSave("EXTREME_LOCATION_TIERS_BULK", extremeLocationTiers);
    await syncSave("EXTREME_LOCATIONS_BULK", extremeLocations);
  };

  const updateCurrency = (symbol: string) => {
    setCurrency(symbol);
    localStorage.setItem("fd_currency", symbol);
  };

  const updatePlatformCommissionRate = (rate: number) => {
    setPlatformCommissionRate(rate);
    localStorage.setItem("fd_platform_commission_rate", String(rate));
    syncSave("SYSTEM_SETTING_UPSERT", { key: "platformCommissionRate", value: String(rate) });
  };

  const updateRiderCommissionSettings = (type: "flat" | "percentage", value: number) => {
    setRiderCommissionType(type);
    setRiderCommissionValue(value);
    localStorage.setItem("fd_rider_commission_type", type);
    localStorage.setItem("fd_rider_commission_value", String(value));
    syncSave("SYSTEM_SETTING_UPSERT", { key: "riderCommissionType", value: type });
    syncSave("SYSTEM_SETTING_UPSERT", { key: "riderCommissionValue", value: String(value) });
  };

  const updateVatSettings = (enabled: boolean, rate: number) => {
    setVatEnabled(enabled);
    setVatRate(rate);
    localStorage.setItem("fd_vat_enabled", String(enabled));
    localStorage.setItem("fd_vat_rate", String(rate));
    syncSave("SYSTEM_SETTING_UPSERT", { key: "vatEnabled", value: String(enabled) });
    syncSave("SYSTEM_SETTING_UPSERT", { key: "vatRate", value: String(rate) });
  };

  const updateMaxCartItems = (limit: number) => {
    setMaxCartItems(limit);
    localStorage.setItem("fd_max_cart_items", String(limit));
    syncSave("SYSTEM_SETTING_UPSERT", { key: "maxCartItems", value: String(limit) });
  };

  const calculateServiceFee = (vendorId: string | undefined, subtotal: number): number => {
    if (!vendorId || subtotal <= 0) return 0;
    const vendorObj = vendors.find(v => v.id === vendorId);
    if (!vendorObj) return 0;

    // 1. Vendor level override has highest priority
    if (vendorObj.serviceFeeType !== undefined && vendorObj.serviceFeeType !== null && vendorObj.serviceFeeValue !== undefined && vendorObj.serviceFeeValue !== null) {
      if (vendorObj.serviceFeeType === "percentage") {
        return Math.round((subtotal * vendorObj.serviceFeeValue) / 100);
      } else {
        return vendorObj.serviceFeeValue;
      }
    }

    // Fallback to legacy field serviceFee
    if (vendorObj.serviceFee !== undefined && vendorObj.serviceFee !== null) {
      return vendorObj.serviceFee;
    }

    // 2. Global service fee settings
    if (globalServiceFeeType === "flat") {
      return globalServiceFeeValue;
    } else if (globalServiceFeeType === "percentage") {
      return Math.round((subtotal * globalServiceFeeValue) / 100);
    }

    // 3. Category level (default fallback)
    const cat = vendorObj.category || "restaurant";
    return (categoryServiceFees[cat] !== undefined && categoryServiceFees[cat] !== null) ? categoryServiceFees[cat] : 300;
  };

  const getRegion = (address: string): string => {
    const addr = address.toLowerCase();
    if (addr.includes("tanke")) return "tanke";
    if (addr.includes("gra")) return "gra";
    if (addr.includes("challenge")) return "challenge";
    if (addr.includes("fate")) return "fate";
    if (addr.includes("adewole")) return "adewole";
    return "other";
  };

  /**
   * Returns the batch delivery slots currently selectable for a given
   * vendor, right now. Only ever returns slots from today (still open) or,
   * once today's are exhausted, tomorrow -- never further out than that.
   * Each entry includes the resolved batchDate/batchTime and whether the
   * discount applies (it always does for a returned slot, since anything
   * past its cutoff is already excluded).
   */
  const getAvailableBatchSlots = (vendorId: string, deliveryAddress?: string): { date: string; time: string; label: string }[] => {
    if (!batchDeliverySystemEnabled) return []; // platform-wide kill switch
    if (!batchDeliveryTimes || batchDeliveryTimes.length === 0) return [];

    const vendor = vendors.find(v => v.id === vendorId);
    if (!vendor) return [];
    if (vendor.batchDeliveryEnabled === false) return []; // vendor opted out

    if (deliveryAddress) {
      const lowerAddress = deliveryAddress.toLowerCase();
      const isZoneExcluded = batchExcludedZones.some(z => lowerAddress.includes(z.toLowerCase()));
      if (isZoneExcluded) return [];
    }

    // Effective cutoff: vendor's own override > their category's setting > platform default
    const categoryDefault = vendor.category ? batchCategoryCutoffs[vendor.category] : undefined;
    const effectiveCutoffMinutes = vendor.batchCutoffOverrideMinutes ?? categoryDefault ?? batchCutoffMinutes;

    const now = new Date();
    const results: { date: string; time: string; label: string }[] = [];

    // Check today first, then tomorrow -- never further.
    for (let dayOffset = 0; dayOffset <= 1 && results.length === 0; dayOffset++) {
      const targetDate = new Date(now);
      targetDate.setDate(targetDate.getDate() + dayOffset);
      // Uses the browser's own local date fields (Nigeria time for a
      // customer actually in Nigeria), not toISOString() -- that
      // converts to UTC first, which can silently roll over to the
      // wrong calendar date late at night or early in the morning.
      const dateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, "0")}-${String(targetDate.getDate()).padStart(2, "0")}`;

      for (const time of batchDeliveryTimes) {
        // Explicitly West Africa Time (+01:00) -- matches the same fix
        // on the backend's own version of this exact calculation, so
        // both sides agree on the same absolute moment regardless of
        // which timezone the browser or server happens to be running
        // in.
        const batchDateTime = new Date(`${dateStr}T${time}:00+01:00`);
        const cutoffTime = new Date(batchDateTime.getTime() - effectiveCutoffMinutes * 60000);
        if (now <= cutoffTime) {
          const label = dayOffset === 0 ? `Today, ${time}` : `Tomorrow, ${time}`;
          results.push({ date: dateStr, time, label });
        }
      }
    }

    return results;
  };

  /** Applies the configured batch discount to a normal delivery fee. */
  const applyBatchDiscount = (normalDeliveryFee: number): number => {
    if (batchDiscountType === "free") return 0;
    if (batchDiscountType === "flat") return Math.max(0, normalDeliveryFee - batchDiscountValue);
    // percentage
    return Math.max(0, Math.round(normalDeliveryFee - (normalDeliveryFee * batchDiscountValue) / 100));
  };

  const calculateDeliveryFee = (vendorId: string | undefined, subtotal: number, deliveryAddress?: string, isReceiptPickup?: boolean): number => {
    if (subtotal <= 0 && !isReceiptPickup) return 0;
    if (globalFreeDelivery) return 0;
    
    if (!vendorId) return 750;
    const vendorObj = vendors.find(v => v.id === vendorId);
    if (!vendorObj) return 750;

    if (vendorObj.freeDelivery) return 0;

    const baseFee = (vendorObj.deliveryFee !== undefined && vendorObj.deliveryFee !== null) ? vendorObj.deliveryFee : 750;

    // Search for extreme location match in the deliveryAddress
    let extremeSurcharge = 0;
    if (deliveryAddress) {
      const lowerAddress = deliveryAddress.toLowerCase();
      for (const ex of extremeLocations) {
        if (!ex || typeof ex.name !== "string") continue; // skip any malformed/corrupted entry
        if (lowerAddress.includes(ex.name.toLowerCase())) {
          const tier = extremeLocationTiers.find(t => t.id === ex.tierId);
          if (tier) {
            extremeSurcharge = tier.surcharge;
            break;
          }
        }
      }
    }

    if (!deliveryAddress) return baseFee + extremeSurcharge;

    const vendorRegion = getRegion(vendorObj.address);
    const customerRegion = getRegion(deliveryAddress);

    // If regions mismatch and both are known, add a cross-district delivery fee of ₦850
    if (vendorRegion !== "other" && customerRegion !== "other" && vendorRegion !== customerRegion) {
      extremeSurcharge += 850;
    }

    // Apply Surge Pricing & Weather Charges
    let totalSurge = 0;
    if (surgeConfig.isSurgeActive) totalSurge += surgeConfig.surgeFee;
    if (surgeConfig.isRainActive) totalSurge += surgeConfig.rainFee;
    if (surgeConfig.isNightActive) {
      const now = new Date();
      const currentH = now.getHours();
      const currentM = now.getMinutes();
      const currentMinutes = currentH * 60 + currentM;
      
      const [startH, startM] = surgeConfig.nightStartTime.split(":").map(Number);
      const [endH, endM] = surgeConfig.nightEndTime.split(":").map(Number);
      const startMinutes = startH * 60 + startM;
      const endMinutes = endH * 60 + endM;
      
      let isNightNow = false;
      if (startMinutes > endMinutes) {
        // Night crosses midnight (e.g. 22:00 to 06:00)
        isNightNow = currentMinutes >= startMinutes || currentMinutes <= endMinutes;
      } else {
        isNightNow = currentMinutes >= startMinutes && currentMinutes <= endMinutes;
      }
      if (isNightNow) totalSurge += surgeConfig.nightFee;
    }

    return baseFee + extremeSurcharge + totalSurge;
  };

  const addEmployee = async (newEmpData: Omit<Employee, "id" | "createdAt">) => {
    // Calls a dedicated action rather than the old pattern of two separate,
    // un-checked syncSave calls (EMPLOYEES_BULK + USER_UPSERT). That old
    // pattern could silently fail (permission-denied, network error, etc.)
    // while still showing "success" and adding the employee to local
    // state -- meaning it would vanish the next time real data got
    // fetched, since it was never actually saved. This waits for a real,
    // confirmed result before touching local state at all.
    const result = await syncSave("EMPLOYEE_CREATE", newEmpData);
    if (!result?.success) {
      return { success: false, error: result?.error || "Failed to create employee. Please check your connection and try again." };
    }

    const newEmp: Employee = result.employee;
    setEmployees(prev => [...prev, newEmp]);

    const newEmpUser = {
      id: newEmp.id,
      email: newEmp.email,
      name: newEmp.name,
      phone: newEmp.phone,
      role: "employee" as UserRole,
      roles: ["customer", "employee" as UserRole],
      createdAt: newEmp.createdAt
    };
    setUsers(prev => [...prev, newEmpUser as User]);

    return { success: true, emailSent: result.emailSent, pinFallback: result.pinFallback };
  };

  const createVendorDirectly = async (data: { businessName: string; ownerName: string; cuisine?: string; email: string; phone: string; address?: string }) => {
    // Mirrors addEmployee's pattern exactly -- one dedicated backend
    // action that creates the user + vendor records atomically, waits
    // for a real confirmed result, and only touches local state on
    // genuine success. Skips the normal self-registration/OTP path
    // entirely, since admin creating the account directly is already
    // vouching for it.
    const result = await syncSave("VENDOR_CREATE", data);
    if (!result?.success) {
      return { success: false, error: result?.error || "Failed to create vendor. Please check your connection and try again." };
    }

    const newVendor: Vendor = result.vendor;
    setVendors(prev => [...prev, newVendor]);

    const newVendorUser = {
      id: newVendor.userId,
      email: data.email.trim().toLowerCase(),
      // The user's own name is the actual owner/contact person, not the
      // business name -- matching how self-registration already keeps
      // these two genuinely separate (firstName/surname vs businessName).
      name: data.ownerName.trim(),
      phone: data.phone.trim(),
      role: "vendor" as UserRole,
      roles: ["customer", "vendor" as UserRole],
      createdAt: newVendor.createdAt
    };
    setUsers(prev => [...prev, newVendorUser as User]);

    return { success: true, emailSent: result.emailSent, pinFallback: result.pinFallback };
  };

  const updateEmployee = (id: string, updatedFields: Partial<Employee>) => {
    const updated = employees.map(emp => emp.id === id ? { ...emp, ...updatedFields } : emp);
    setEmployees(updated);
    syncSave("EMPLOYEES_BULK", updated);

    const existingUser = users.find(u => u.id === id);
    if (existingUser) {
      const updatedEmpUser = {
        ...existingUser,
        name: updatedFields.name || existingUser.name,
        email: updatedFields.email || existingUser.email,
        phone: updatedFields.phone || existingUser.phone,
        role: (updatedFields.status === "inactive" ? "customer" : "employee") as UserRole
      };
      syncSave("USER_UPSERT", updatedEmpUser);
      setUsers(prev => prev.map(u => (u.id === id ? updatedEmpUser : u)));
    }
  };

  const removeEmployee = (id: string) => {
    const updated = employees.filter(emp => emp.id !== id);
    setEmployees(updated);
    syncSave("EMPLOYEE_DELETE", { id });

    syncSave("USER_DELETE", { id });
    setUsers(prev => prev.filter(u => u.id !== id));
  };

  // Cloud SQL Sync helper
  const syncSave = async (type: string, payload: any) => {
    try {
      const token = localStorage.getItem("fd_jwt_token");

      // Bulk writes (USERS_BULK, VENDORS_BULK, etc.) require admin auth on the
      // server. Attempting one with no token, or as a logged-in non-admin user
      // (customer/vendor/rider), is guaranteed to fail — this was firing on
      // every periodic poll for every such visitor, spamming the console with
      // doomed 401s for no benefit. Skip the network call entirely in that
      // case; anything else (including USER_UPSERT, which legitimately runs
      // unauthenticated for new registrations) still goes through as before.
      const isCurrentUserAdmin = !!currentUser && (
        currentUser.role === "admin" ||
        currentUser.roles?.includes("admin") ||
        ["azeezlukman122@gmail.com", "omotayo111111@gmail.com", "ptrcrwlnd@gmail.com"].includes(currentUser.email?.toLowerCase())
      );
      if (type.endsWith("_BULK") && (!token || !isCurrentUserAdmin)) {
        return { success: false, error: "Skipped: bulk sync requires an authenticated admin session." };
      }

      const headers: any = { "Content-Type": "application/json" };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }
      // Note: no early return when there's no token. The backend explicitly allows
      // unauthenticated USER_UPSERT (new registrations) and empty-table bulk seeding —
      // bailing out here silently dropped brand-new user accounts before they ever
      // reached the database.

      const res = await fetch("/api/sync/save", {
        method: "POST",
        headers,
        body: JSON.stringify({ type, payload }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        console.error(`[syncSave] "${type}" failed with status ${res.status}: ${errText}`);

        // A 401 here means the token itself is missing/expired/invalid --
        // distinct from a 403 (logged in, but not allowed to do this).
        // Previously this just surfaced as a confusing error on whatever
        // form the person happened to be filling in, while the app still
        // looked "logged in" (the session snapshot in localStorage has no
        // expiry of its own, only the token does) -- someone could sit
        // logged in for days, only to hit this the moment they tried to
        // do something like apply as a vendor. Clear the stale session and
        // send them to a real re-login instead of leaving them stuck.
        if (res.status === 401 && type !== "USER_UPSERT") {
          localStorage.removeItem("fd_jwt_token");
          localStorage.removeItem("fd_session_user");
          setCurrentUser(null);
          window.location.href = "/login?sessionExpired=1";
          return { success: false, error: "Your session has expired. Please log in again." };
        }

        // The server sends a real, specific reason for most failures
        // (e.g. "This user has order history and cannot be permanently
        // deleted...") -- previously this was logged to the console but
        // then discarded here in favor of a generic "Sync failed (400)",
        // meaning every caller across the whole app that surfaces
        // result.error to the person using it was showing that generic
        // message instead of the actual, specific reason.
        let specificError = "";
        try {
          const parsed = JSON.parse(errText);
          if (parsed?.error) specificError = parsed.error;
        } catch {
          // Not JSON -- fall through to the generic message below.
        }
        return { success: false, error: specificError || `Sync failed (${res.status})` };
      }

      const data = await res.json().catch(() => ({}));
      return { success: true, ...data };
    } catch (err: any) {
      console.error(`[syncSave] "${type}" threw an error:`, err?.message || err);
      return { success: false, error: err?.message || String(err) };
    }
  };

  // Update localStorage whenever values change and sync to Cloud SQL
  const persistVendors = (newVendors: Vendor[]) => {
    setVendors(newVendors);
    return syncSave("VENDORS_BULK", newVendors);
  };

  const persistProducts = (newProducts: Product[]) => {
    setProducts(newProducts);
    syncSave("PRODUCTS_BULK", newProducts);
  };

  const persistOrders = (newOrders: Order[]) => {
    setOrders(newOrders);
    syncSave("ORDERS_BULK", newOrders);
  };

  const persistRiders = (newRiders: Rider[]) => {
    setRiders(newRiders);
    return syncSave("RIDERS_BULK", newRiders);
  };

  // AUTH ACTIONS
  const checkUser = async (identifier: string) => {
    try {
      const response = await fetch("/api/auth/check-user", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier })
      });
      if (!response.ok) throw new Error("Backend check failed");
      const contentType = response.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        throw new Error("Invalid response format");
      }
      return await response.json();
    } catch (err) {
      // Fallback to local users array if backend is unavailable
      const identifierLower = identifier.trim().toLowerCase();
      const localUser = users.find(
        (u) => u.email.toLowerCase() === identifierLower || u.phone === identifier
      );
      if (localUser) {
        return { exists: true, user: localUser };
      }
      return { exists: false, error: "Network error" };
    }
  };

  const finalizeLogin = (user: any, token: string, role: UserRole) => {
    const loggedInUser = { ...user, role, roles: user.roles || [user.role] };
    setCurrentUser(loggedInUser);
    localStorage.setItem("fd_session_user", JSON.stringify(loggedInUser));
    localStorage.setItem("fd_jwt_token", token);
    
    if (role === "vendor") {
      const v = vendors.find(vend => vend.userId === user.id);
      setCurrentVendor(v || null);
    } else if (role === "rider") {
      const r = riders.find(rid => rid.userId === user.id);
      setCurrentRider(r || null);
    }
  };

  const login = async (identifier: string, pin: string, role: UserRole, preventStateUpdate: boolean = false) => {
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: identifier, pin })
      });

      // A non-2xx status (like 401 for a wrong PIN) is not necessarily a
      // failure to reach the server -- the backend often sends a
      // perfectly well-formed, specific error message alongside it (e.g.
      // "Invalid email or PIN"). Try to read that real message first;
      // only fall back to a generic failure if the response genuinely
      // isn't parseable JSON at all.
      const contentType = response.headers.get("content-type");
      if (!contentType || !contentType.includes("application/json")) {
        throw new Error("Invalid response format");
      }
      const data = await response.json();

      if (!response.ok || !data.success) {
        return { success: false, error: data.error || "Login failed. Please check your credentials and try again." };
      }
      
      const user = data.user;
      const userRoles = user.roles || [user.role];
      if (!userRoles.includes(role)) {
        return { success: false, error: `This account does not have the ${role} role. Available roles: ${userRoles.join(", ")}.` };
      }
      
      if (!preventStateUpdate) {
        finalizeLogin(user, data.token, role);
      }
      
      return { success: true, user: { ...user, role, roles: userRoles }, token: data.token };
    } catch (err) {
      // Previously this silently fell back to a fake, locally-generated
      // token ("local_token_" + id) whenever the real login request failed
      // for any reason (network blip, cold start, brief server hiccup).
      // The person appeared fully logged in with no error shown — but that
      // fake token isn't a real signed JWT, so the backend correctly
      // rejects it as unauthorized (401) the moment they try to do
      // anything requiring real authentication, like applying to become a
      // vendor/rider or placing an order. This was the actual root cause
      // of those 401 errors: a broken, silent half-logged-in state that
      // looked fine until the very next real action.
      //
      // A fake local session was never functional for anything requiring
      // backend confirmation anyway, so removing it doesn't remove any
      // working capability — it just means a failed login is reported
      // honestly instead of hidden until it breaks something else later.
      console.error("[login] Backend login failed:", err);
      return {
        success: false,
        error: "Unable to reach the server right now. Please check your connection and try again.",
      };
    }
  };

  const register = async (
    name: string,
    email: string,
    phone: string,
    role: UserRole,
    gender?: string,
    extra?: { businessName?: string; cuisine?: string; vehicleType?: string; pin?: string }
  ) => {
    const cleansedEmail = email.trim().toLowerCase();
    
    // Secure backend check instead of insecure local check
    const checkRes = await checkUser(cleansedEmail);
    if (checkRes.exists) {
      return { success: false, error: "An account with this email already exists." };
    }

    const checkPhone = await checkUser(phone);
    if (checkPhone.exists) {
      return { success: false, error: "An account with this phone number already exists." };
    }

    const newUserId = generateId();
    const newUser: User = {
      id: newUserId,
      email: cleansedEmail,
      name,
      phone,
      role,
      roles: role === "customer" ? ["customer"] : ["customer", role],
      gender: gender || undefined,
      createdAt: new Date().toISOString(),
      pin: extra?.pin || undefined
    };

    syncSave("USER_UPSERT", newUser);
    setUsers(prev => [...prev, newUser]);

    // If role is vendor, register a vendor profile as well
    if (role === "vendor") {
      const newVendor: Vendor = {
        id: "v-" + generateId(),
        userId: newUserId,
        name: extra?.businessName || `${name}'s Eatery`,
        description: `Freshly prepared ${extra?.cuisine || "delicious"} food.`,
        cuisine: extra?.cuisine || "Continental",
        image: "/images/burger.jpg",
        rating: 5.0,
        address: "Food Street Market, District 1",
        status: "pending", // Admins approve vendors
        createdAt: new Date().toISOString()
      };
      const updatedVendors = [...vendors, newVendor];
      persistVendors(updatedVendors);
      setCurrentVendor(newVendor);
    } 

    // If role is rider, register a rider profile
    else if (role === "rider") {
      const vType = (extra?.vehicleType || "motorcycle") as Rider["vehicleType"];
      const newRider: Rider = {
        id: "r-" + generateId(),
        userId: newUserId,
        name,
        phone,
        vehicleType: vType,
        status: "pending", // Admins approve riders
        isAvailable: true,
        createdAt: new Date().toISOString()
      };
      const updatedRiders = [...riders, newRider];
      persistRiders(updatedRiders);
      setCurrentRider(newRider);
    }

    setCurrentUser(newUser);
    localStorage.setItem("fd_session_user", JSON.stringify(newUser));

    // Ensure the backend has this user before attempting login to get the JWT
    const syncResult = await syncSave("USER_UPSERT", newUser);

    // Tracks whether the auto-login genuinely obtained a real token --
    // previously this whole block was silently swallowed on any failure
    // (a network hiccup, a timing issue), leaving the person's account
    // correctly created but with no real token stored anywhere. The
    // frontend still showed them as "logged in" (the session snapshot has
    // no expiry of its own), so nothing looked wrong until the first time
    // they tried to do something requiring real auth -- like applying to
    // become a vendor or rider -- which would then fail with a confusing
    // "please log in" error despite them never having logged out.
    let autoLoginSucceeded = false;
    if (extra?.pin) {
      try {
        const response = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: newUser.email, pin: extra.pin })
        });
        const data = await response.json();
        if (data.success && data.token) {
          localStorage.setItem("fd_jwt_token", data.token);
          autoLoginSucceeded = true;
        }
      } catch (e) {
        console.error("[register] Auto-login after registration failed:", e);
      }
    }

    if (!syncResult?.success) {
      return {
        success: true,
        warning: "Your account was created on this device, but we couldn't confirm it saved to the server. If you can't log in from another device, please try registering again.",
      };
    }

    if (!autoLoginSucceeded) {
      // Don't leave them looking "logged in" with no real token behind it --
      // that's exactly the confusing state that caused this bug in the
      // first place. Clear the optimistic session so the app correctly
      // shows them as logged out, and they go through the real login
      // form (already proven to reliably obtain and store a token)
      // instead of silently limping along on a session that looks valid
      // but isn't.
      setCurrentUser(null);
      localStorage.removeItem("fd_session_user");
      return {
        success: true,
        warning: "Your account was created, but we couldn't automatically sign you in. Please log in with your new PIN to continue.",
      };
    }

    return { success: true };
  };

  const logout = () => {
    // Stop this phone receiving the logged-out account's alerts.
    removePushSubscription();
    setCurrentUser(null);
    setCurrentVendor(null);
    setCurrentRider(null);
    setCart([]);
    localStorage.removeItem("fd_session_user");
    localStorage.removeItem("fd_jwt_token"); // Clear JWT on logout
  };

  const switchRole = (newRole: UserRole) => {
    if (!currentUser) return;
    const userRoles = currentUser.roles || [currentUser.role];
    if (!userRoles.includes(newRole)) {
      console.warn("User does not have role:", newRole);
      return;
    }
    const updated = { ...currentUser, role: newRole, roles: userRoles };
    setCurrentUser(updated);
    localStorage.setItem("fd_session_user", JSON.stringify(updated));

    if (newRole === "vendor") {
      const v = vendors.find(vend => vend.userId === currentUser.id);
      setCurrentVendor(v || null);
    } else if (newRole === "rider") {
      const r = riders.find(rid => rid.userId === currentUser.id);
      setCurrentRider(r || null);
    } else {
      setCurrentVendor(null);
      setCurrentRider(null);
    }
  };

  const applyForVendor = async (businessName: string, cuisine: string, extra?: { businessRegNo?: string; foodPermitNo?: string; verificationDoc?: string }): Promise<{ success: boolean; error?: string }> => {
    if (!currentUser) return { success: false, error: "Not logged in" };

    const existingV = vendors.find(v => v.userId === currentUser.id);
    if (existingV) {
      if (existingV.status === "approved") {
        return { success: false, error: "You are already an approved vendor." };
      } else if (existingV.status === "pending") {
        return { success: false, error: "Your vendor application is already pending approval." };
      }
    }

    const newVendor: Vendor = {
      id: "v-" + generateId(),
      userId: currentUser.id,
      name: businessName,
      description: `Freshly prepared ${cuisine} food.`,
      cuisine: cuisine,
      image: "/images/hero.jpg",
      rating: 5.0,
      address: "Food Street Market, District 1",
      status: "pending",
      createdAt: new Date().toISOString(),
      businessRegNo: extra?.businessRegNo,
      foodPermitNo: extra?.foodPermitNo,
      verificationDoc: extra?.verificationDoc,
    };

    // Individual VENDOR_UPSERT — not VENDORS_BULK, which requires admin auth
    // and silently rejected every real applicant's own submission.
    const result = await syncSave("VENDOR_UPSERT", newVendor);
    if (!result?.success) {
      console.error("[applyForVendor] Failed to submit vendor application:", result?.error);
      return { success: false, error: result?.error || "Failed to submit your application. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedVendor = result.vendor ? { ...newVendor, ...result.vendor } : newVendor;
    // Filter out previously rejected vendor profile to allow re-application
    const updatedVendors = vendors.filter(v => v.userId !== currentUser.id || v.status !== "rejected").concat(confirmedVendor);
    setVendors(updatedVendors);

    addNotification(
      "admin",
      "New Vendor Application 🏪",
      `${currentUser.name} has submitted a vendor application for '${businessName}' (${cuisine}).`,
      "system"
    );

    return { success: true };
  };

  const applyForRider = async (vehicleType: "bicycle" | "motorcycle" | "car", extra?: { licenseNo?: string; plateNo?: string; nationalIdNo?: string; verificationDoc?: string }): Promise<{ success: boolean; error?: string }> => {
    if (!currentUser) return { success: false, error: "Not logged in" };

    const existingR = riders.find(r => r.userId === currentUser.id);
    if (existingR) {
      if (existingR.status === "approved") {
        return { success: false, error: "You are already an approved rider." };
      } else if (existingR.status === "pending") {
        return { success: false, error: "Your rider application is already pending approval." };
      }
    }

    const newRider: Rider = {
      id: "r-" + generateId(),
      userId: currentUser.id,
      name: currentUser.name,
      phone: currentUser.phone,
      vehicleType,
      status: "pending",
      isAvailable: true,
      createdAt: new Date().toISOString(),
      licenseNo: extra?.licenseNo,
      plateNo: extra?.plateNo,
      nationalIdNo: extra?.nationalIdNo,
      verificationDoc: extra?.verificationDoc,
    };

    // Individual RIDER_UPSERT — not RIDERS_BULK, which requires admin auth
    // and silently rejected every real applicant's own submission.
    const result = await syncSave("RIDER_UPSERT", newRider);
    if (!result?.success) {
      console.error("[applyForRider] Failed to submit rider application:", result?.error);
      return { success: false, error: result?.error || "Failed to submit your application. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedRider = result.rider ? { ...newRider, ...result.rider } : newRider;
    // One profile per account: replace whatever we had for this person.
    const updatedRiders = riders.filter(r => r.userId !== currentUser.id && r.id !== confirmedRider.id).concat(confirmedRider);
    setRiders(updatedRiders);

    addNotification(
      "admin",
      "New Rider Application 🚴",
      `${currentUser.name} has applied to become a rider using a ${vehicleType}.`,
      "system"
    );

    return { success: true };
  };

  // Helper designed for review to switch roles seamlessly
  const overrideUserRole = (role: UserRole) => {
    // Finds or creates a sample user for that role
    let targetUser = users.find(u => hasRole(u, role));
    if (!targetUser) {
      // Auto-creates a robust preset so developer has immediate access
      const id = `${role}-guest`;
      targetUser = {
        id,
        email: `${role}@gmail.com`,
        name: `Sample ${role.charAt(0).toUpperCase() + role.slice(1)}`,
        phone: "+234 803 123 4567",
        role,
        roles: role === "customer" ? ["customer"] : ["customer", role],
        createdAt: new Date().toISOString()
      };
      syncSave("USER_UPSERT", targetUser);
      setUsers(prev => [...prev, targetUser as User]);
    } else {
      // Ensure roles is initialized with at least customer and their current role
      const currentRoles = targetUser.roles || [targetUser.role];
      if (!currentRoles.includes("customer")) {
        currentRoles.unshift("customer");
      }
      if (!currentRoles.includes(role)) {
        currentRoles.push(role);
      }
      targetUser = {
        ...targetUser,
        roles: currentRoles
      };
      const confirmedTargetUser = targetUser;
      syncSave("USER_UPSERT", confirmedTargetUser);
      setUsers(prev => prev.map(u => (u.id === confirmedTargetUser.id ? confirmedTargetUser : u)));
    }

    setCurrentUser(targetUser);
    localStorage.setItem("fd_session_user", JSON.stringify(targetUser));

    if (role === "vendor") {
      let v = vendors.find(vend => vend.userId === targetUser?.id);
      if (!v) {
        // Create sample approved vendor
        v = {
          id: "v-" + generateId(),
          userId: targetUser.id,
          name: "Spicy Dynasty Express",
          description: "Stir-fried delicacies, sizzling dim sums, and fiery noodle bowls.",
          cuisine: "Asian",
          image: "/images/jollof.jpg",
          rating: 4.7,
          address: "88 Wok St, Owode District",
          status: "approved",
          createdAt: new Date().toISOString()
        };
        persistVendors([...vendors, v]);
      }
      setCurrentVendor(v);
    } else if (role === "rider") {
      let r = riders.find(rid => rid.userId === targetUser?.id);
      if (!r) {
        r = {
          id: "r-" + generateId(),
          userId: targetUser.id,
          name: targetUser.name,
          phone: targetUser.phone,
          vehicleType: "bicycle",
          status: "approved",
          isAvailable: true,
          createdAt: new Date().toISOString()
        };
        persistRiders([...riders, r]);
      }
      setCurrentRider(r);
    }
  };

  const updateProfile = async (name: string, phone: string, gender?: string, profileImage?: string): Promise<{ success: boolean; error?: string }> => {
    if (!currentUser) return { success: false, error: "Not logged in" };
    const candidateUser = { ...currentUser, name, phone, gender, profileImage };

    const result = await syncSave("USER_UPSERT", candidateUser);
    if (!result?.success) {
      console.error("[updateProfile] Failed to update profile:", result?.error);
      return { success: false, error: result?.error || "Failed to save your changes. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    // (The server never returns the pin hash, so this merge can't clobber it.)
    const confirmedUser = result.user ? { ...candidateUser, ...result.user } : candidateUser;
    const updatedUsers = users.map(u => u.id === currentUser.id ? confirmedUser : u);
    setUsers(updatedUsers);
    setCurrentUser(confirmedUser);
    localStorage.setItem("fd_session_user", JSON.stringify(confirmedUser));

    // Also sync the secondary user profiles if matching
    if (currentUser.role === "vendor") {
      // Do not overwrite Vendor Name
    } else if (currentUser.role === "rider") {
      const r = riders.find(rid => rid.userId === currentUser.id);
      if (r) {
        const updatedR = { ...r, name, phone };
        persistRiders(riders.map(item => item.id === r.id ? updatedR : item));
        setCurrentRider(updatedR);
      }
    }

    return { success: true };
  };

  const resetUserPin = async (userId: string, newPin: string): Promise<{ success: boolean; error?: string }> => {
    const targetUser = users.find(u => u.id === userId);
    if (!targetUser) return { success: false, error: "User not found" };
    const candidateUser = { ...targetUser, pin: newPin };

    const result = await syncSave("USER_UPSERT", candidateUser);
    if (!result?.success) {
      console.error("[resetUserPin] Failed to reset PIN:", result?.error);
      return { success: false, error: result?.error || "Failed to reset the PIN. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    // (The server never returns the pin hash, so this merge can't clobber it —
    // we intentionally keep our own locally-set newPin as the source of truth here.)
    const confirmedUser = result.user ? { ...candidateUser, ...result.user, pin: newPin } : candidateUser;
    const updatedUsers = users.map(u => u.id === userId ? confirmedUser : u);
    setUsers(updatedUsers);

    if (currentUser && currentUser.id === userId) {
      setCurrentUser(confirmedUser);
      localStorage.setItem("fd_session_user", JSON.stringify(confirmedUser));
    }

    return { success: true };
  };

  // CART ACTIONS
  const addToCart = (product: Product, selectedAddons: Addon[] = []) => {
    const currentTotalQty = cart.reduce((sum, item) => sum + item.quantity, 0);

    if (cart.length > 0 && cart[0].product.vendorId !== product.vendorId) {
      // Clear cart first if item belongs to a different vendor (standard food rule)
      const newItem: CartItem = {
        id: "cart-" + generateId(),
        product,
        quantity: 1,
        selectedAddons,
      };
      setCart([newItem]);
    } else {
      // Find if we have an item with the exact same product ID AND exact same selected addons
      const index = cart.findIndex(item => {
        if (item.product.id !== product.id) return false;
        const itemAddons = item.selectedAddons || [];
        if (itemAddons.length !== selectedAddons.length) return false;
        // Check that all selectedAddons are in itemAddons with exact same quantities
        const sSorted = [...selectedAddons].sort((a, b) => a.id.localeCompare(b.id));
        const iSorted = [...itemAddons].sort((a, b) => a.id.localeCompare(b.id));
        return sSorted.every((sa, i) => sa.id === iSorted[i].id && (sa.quantity || 1) === (iSorted[i].quantity || 1));
      });

      if (index > -1) {
        if (currentTotalQty + 1 > maxCartItems) {
          alert(`Maximum Order Limit Reached: A dispatch bike can convey a maximum of ${maxCartItems} items per order to guarantee safe transportation.`);
          return;
        }
        const newCart = [...cart];
        newCart[index].quantity += 1;
        setCart(newCart);
      } else {
        if (currentTotalQty + 1 > maxCartItems) {
          alert(`Maximum Order Limit Reached: A dispatch bike can convey a maximum of ${maxCartItems} items per order to guarantee safe transportation.`);
          return;
        }
        const newItem: CartItem = {
          id: "cart-" + generateId(),
          product,
          quantity: 1,
          selectedAddons,
        };
        setCart([...cart, newItem]);
      }
    }
  };

  const removeFromCart = (id: string) => {
    if (cart.some(item => item.id === id)) {
      setCart(cart.filter(item => item.id !== id));
    } else {
      // Fallback: match by product.id
      setCart(cart.filter(item => item.product.id !== id));
    }
  };

  const updateCartQuantity = (id: string, quantity: number) => {
    if (quantity <= 0) {
      removeFromCart(id);
      return;
    }

    const itemToUpdate = cart.find(item => item.id === id) || cart.find(item => item.product.id === id);
    if (itemToUpdate) {
      const otherItemsQty = cart
        .filter(item => item.id !== itemToUpdate.id)
        .reduce((sum, item) => sum + item.quantity, 0);
      const prospectiveTotalQty = otherItemsQty + quantity;
      
      if (prospectiveTotalQty > maxCartItems) {
        alert(`Maximum Order Limit Reached: A dispatch bike can convey a maximum of ${maxCartItems} items per order to guarantee safe transportation.`);
        return;
      }
    }

    if (cart.some(item => item.id === id)) {
      setCart(cart.map(item => item.id === id ? { ...item, quantity } : item));
    } else {
      // Fallback: match by product.id
      setCart(cart.map(item => item.product.id === id ? { ...item, quantity } : item));
    }
  };

  const clearCart = () => setCart([]);

  useEffect(() => {
    if (!currentUser?.id) return;
    const payload = cart.map(i => ({
      productId: i.product.id,
      quantity: i.quantity,
      addons: (i.selectedAddons || []).map(a => ({ name: a.name, price: a.price, quantity: a.quantity || 1 })),
    }));
    const sig = JSON.stringify(payload);
    if (sig === lastSyncedCart.current) return;
    window.clearTimeout(cartSyncTimer.current);
    cartSyncTimer.current = window.setTimeout(() => {
      lastSyncedCart.current = sig;
      postJson("/api/cart", { items: payload }, "PUT");
    }, 2000);
    return () => window.clearTimeout(cartSyncTimer.current);
  }, [cart, currentUser?.id]);

  // Replaces an existing cart item's addons in place, keeping the same
  // cart entry (and its quantity) rather than adding a new, separate
  // line -- used when a customer edits an item's customization from the
  // Cart page instead of removing and re-adding it from scratch.
  const updateCartItemAddons = (cartItemId: string, newSelectedAddons: Addon[]) => {
    setCart(prev => prev.map(item => item.id === cartItemId ? { ...item, selectedAddons: newSelectedAddons } : item));
  };

  // CHECKOUT & CUSTOMER ACTIONS
  const placeOrder = async (deliveryAddress: string, paymentMethod: string, deliveryPhone?: string, receiptImage?: string, options?: { orderType?: "receipt_pickup"; vendorId?: string; receiptImageOrQr?: string; receiptNote?: string; batchDate?: string; batchTime?: string; specialInstructions?: string; deliveryLat?: number; deliveryLng?: number; quotedFees?: { deliveryFee: number; serviceFee: number; tax: number } }): Promise<{ success: boolean; orderId?: string; error?: string; priceChanged?: boolean }> => {
    let activeUser = currentUser;
    if (!activeUser) {
      const savedSession = localStorage.getItem("fd_session_user");
      if (savedSession) {
        try {
          activeUser = JSON.parse(savedSession);
        } catch {}
      }
    }
    if (!activeUser) return { success: false, error: "Not logged in" };

    const isReceiptPickup = options?.orderType === "receipt_pickup";

    // A receipt-pickup order is proof of a purchase made *outside* the app
    // (an external receipt/QR code), so it legitimately has no cart items.
    // A normal order still requires a non-empty cart.
    if (!isReceiptPickup && cart.length === 0) return { success: false, error: "Your cart is empty" };

    let vendorObj: Vendor | undefined;
    if (isReceiptPickup) {
      vendorObj = vendors.find(v => v.id === options?.vendorId);
    } else {
      const firstProduct = cart[0].product;
      vendorObj = vendors.find(v => v.id === firstProduct.vendorId);
    }

    if (!vendorObj) {
      return { success: false, error: "Vendor not found" };
    }

    const total = cart.reduce((sum, item) => {
      const addonCost = (item.selectedAddons || []).reduce((acc, ad) => acc + ((ad.price ?? 0) * (ad.quantity ?? 1)), 0);
      return sum + ((item.product.price + addonCost) * item.quantity);
    }, 0);
    const tax = vatEnabled ? Math.round(total * (vatRate / 100)) : 0;
    let deliveryFee = calculateDeliveryFee(vendorObj.id, total, deliveryAddress, isReceiptPickup);
    // Receipt pickups: the server has always enforced a ₦50 minimum.
    const serviceFee = isReceiptPickup ? Math.max(50, receiptPickupConfig.flatServiceFee || 0) : calculateServiceFee(vendorObj.id, total);

    // Batch delivery: re-validate the selection is still actually open right
    // now (the customer may have sat on the checkout page long enough for
    // the cutoff to pass) and apply the discount to the delivery fee.
    if (options?.batchDate && options?.batchTime) {
      const stillValid = getAvailableBatchSlots(vendorObj.id, deliveryAddress).some(
        s => s.date === options.batchDate && s.time === options.batchTime
      );
      if (!stillValid) {
        return { success: false, error: "That batch is no longer available. Please choose a different one or order now." };
      }
      deliveryFee = applyBatchDiscount(deliveryFee);
    }

    // The checkout screen shows the SERVER's price (distance-based fees
    // can only be worked out there). Send exactly what the customer saw;
    // the server re-checks it and refuses if it no longer matches.
    let sentTax = tax;
    let sentServiceFee = serviceFee;
    if (options?.quotedFees) {
      deliveryFee = options.quotedFees.deliveryFee;
      sentServiceFee = options.quotedFees.serviceFee;
      sentTax = options.quotedFees.tax;
    }

    try {
      let token = localStorage.getItem("fd_jwt_token");

      // JWTs are valid for 7 days, but nothing else in the app proactively
      // refreshes one before it expires, so by this point in checkout it's
      // common to have either a stale-but-present token, or no token at
      // all (e.g. an earlier action in this same visit already hit a 401
      // and cleared it). Try a silent refresh with whatever's there first,
      // so an ordinary expired token keeps working without interrupting
      // someone who may have already paid and is just submitting proof.
      //
      // NOTE: this deliberately no longer tries to "log back in" using
      // activeUser.pin -- that field is the bcrypt HASH of the real PIN
      // (that's all the backend ever sends back), never the actual PIN,
      // so that old approach could never succeed and silently guaranteed
      // this exact dead end every time a token went missing.
      // Renew the login first. If that fails (e.g. the login is too old),
      // the old token is useless -- don't send it and fail AFTER the
      // customer has paid; ask for their PIN right here instead.
      if (token) {
        const renewal = await ensureFreshToken(true);
        token = renewal === "expired" ? null : localStorage.getItem("fd_jwt_token");
        const left = token ? tokenSecondsLeft(token) : null;
        if (left !== null && left <= 0) token = null;
      }

      if (!token && activeUser?.email) {
        const reauthPin = window.prompt(
          "Your session needs to be refreshed to finish this order. Please re-enter your login PIN to continue -- your order details are still here:"
        );
        if (reauthPin) {
          const reauthResult = await login(activeUser.email, reauthPin, (activeUser.role as UserRole) || "customer");
          if (reauthResult.success && reauthResult.token) {
            token = reauthResult.token;
          } else {
            return { success: false, error: reauthResult.error || "That PIN didn't work. Please log out and back in, then try again." };
          }
        } else {
          return { success: false, error: "Login is required to complete this order." };
        }
      }

      if (!token) {
        return { success: false, error: "Unable to verify your session. Please log out completely and log back in, then try again." };
      }

      const checkoutBody = JSON.stringify({
          customerId: activeUser.id,
          customerName: activeUser.name,
          customerPhone: deliveryPhone || activeUser.phone || "N/A",
          vendorId: vendorObj.id,
          vendorName: vendorObj.name,
          deliveryAddress,
          paymentMethod,
          serviceFee: sentServiceFee,
          deliveryFee,
          tax: sentTax,
          deliveryLat: options?.deliveryLat,
          deliveryLng: options?.deliveryLng,
          orderType: options?.orderType,
          receiptImage,
          receiptImageOrQr: options?.receiptImageOrQr,
          receiptNote: options?.receiptNote,
          batchDate: options?.batchDate,
          batchTime: options?.batchTime,
          specialInstructions: options?.specialInstructions,
          items: isReceiptPickup ? [] : cart.map(item => ({
            productId: item.product.id,
            name: item.product.name,
            price: item.product.price,
            quantity: item.quantity,
            selectedAddons: item.selectedAddons
          }))
        });
      const sendCheckout = (t: string) => fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${t}`, "X-Auth-Token": t },
        body: checkoutBody,
      });

      let res = await sendCheckout(token);
      let data = await res.json();

      // Login rejected: never make a customer who may have already paid
      // start over. Ask for their PIN and send the SAME order again.
      if ((res.status === 401 || res.status === 403) && /jwt|token/i.test(String(data?.error || "")) && activeUser?.email) {
        const pin = window.prompt("For your security, please re-enter your login PIN to finish this order. Your order and payment receipt are still here:");
        if (!pin) return { success: false, error: "Please confirm your PIN to finish this order. Nothing has been lost -- press Place Order again." };
        const again = await login(activeUser.email, pin, (activeUser.role as UserRole) || "customer");
        if (!again.success || !again.token) {
          return { success: false, error: again.error || "That PIN didn't work. Press Place Order to try again -- your order is still here." };
        }
        res = await sendCheckout(again.token);
        data = await res.json();
      }
      if (res.status === 409 && data.priceChanged) {
        // Fees changed between showing the total and placing the order --
        // the checkout screen refreshes its total and the customer confirms.
        return { success: false, error: data.error, priceChanged: true };
      }
      if (!data.success || res.status === 401 || res.status === 403) {
        if (res.status === 401 || res.status === 403) {
          alert((data.error || "We couldn't confirm your login.") + "\n\nYour order is still here. Please press Place Order again.");
        } else {
          alert(data.error || "Checkout failed");
        }
        return { success: false, error: data.error || "Checkout failed" };
      }

      clearCart();

      // Trigger role-based notifications
      addNotification(
        activeUser.id,
        "Order Placed Successfully! 🍲",
        `Your order #${data.orderId} with ${vendorObj.name} has been placed.`,
        "order",
        data.orderId
      );

      addNotification(
        vendorObj.userId,
        "New Order Received! 🔔",
        `You have received a new order #${data.orderId} from ${activeUser.name}.`,
        "system",
        data.orderId
      );

      const allAdmins = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
      allAdmins.forEach(admin => {
        addNotification(
          admin.id,
          "New Order Alert 🚀",
          `Order #${data.orderId} was just placed at ${vendorObj.name}.`,
          "system",
          data.orderId
        );
      });

      // Create local order object for immediate UI update
      const newOrder: Order = {
        id: data.orderId,
        customerId: activeUser.id,
        customerName: activeUser.name,
        customerPhone: deliveryPhone || activeUser.phone || "N/A",
        vendorId: vendorObj.id,
        vendorName: vendorObj.name,
        status: isReceiptPickup && (paymentMethod === "bank_transfer" || paymentMethod?.toLowerCase().includes("bank transfer")) ? "awaiting_payment_verification" : "pending",
        totalAmount: data.finalTotal || total,
        deliveryAddress,
        paymentMethod,
        createdAt: new Date().toISOString(),
        serviceFee,
        deliveryFee,
        tax,
        orderType: options?.orderType,
        paymentReceiptUrl: receiptImage,
        receiptImageOrQr: options?.receiptImageOrQr,
        receiptNote: options?.receiptNote,
        batchDate: options?.batchDate,
        batchTime: options?.batchTime,
        specialInstructions: options?.specialInstructions,
        items: isReceiptPickup ? [] : cart.map(item => ({
          id: "oi-" + generateId(),
          orderId: data.orderId,
          productId: item.product.id,
          name: item.product.name,
          price: item.product.price,
          quantity: item.quantity
        }))
      };
      
      const updatedOrders = [newOrder, ...orders];
      setOrders(updatedOrders);
      // We don't call persistOrders because the server already saved it.

      return { success: true, orderId: data.orderId };
    } catch (error) {
      console.error("Checkout error:", error);
      return { success: false, error: "Checkout failed" };
    }
  };

  const addReview = async (vendorId: string, rating: number, comment: string): Promise<{ success: boolean; error?: string }> => {
    if (!currentUser) return { success: false, error: "Not logged in" };

    const newReview: Review = {
      id: "rev-" + generateId(),
      vendorId,
      customerId: currentUser.id,
      author: currentUser.name || "Anonymous",
      rating,
      comment,
      createdAt: new Date().toISOString(),
    };

    const result = await syncSave("REVIEW_UPSERT", newReview);
    if (!result?.success) {
      console.error("[addReview] Failed to save review:", result?.error);
      return { success: false, error: result?.error || "Failed to submit your review. Please check your connection and try again." };
    }

    // 1. Persist the review locally now that the server has confirmed it.
    const updatedReviews = [newReview, ...reviews];
    setReviews(updatedReviews);

    // 2. Use the vendor's average rating exactly as the server computed and
    // persisted it — the server recalculates this itself as part of saving
    // the review (a customer isn't authorized to directly upsert a vendor
    // record, so a separate client-side VENDOR_UPSERT call here would only
    // ever be rejected).
    if (typeof result.vendorRating === "number") {
      const updatedVendors = vendors.map(v =>
        v.id === vendorId ? { ...v, rating: result.vendorRating } : v
      );
      setVendors(updatedVendors);
    }

    return { success: true };
  };

  // NOTIFICATION ACTIONS
  const addNotification = (userId: string, title: string, message: string, type: AppNotification["type"], relatedId?: string) => {
    const newNotif: AppNotification = {
      id: "notif-" + generateId(),
      userId,
      title,
      message,
      type,
      read: false,
      createdAt: new Date().toISOString(),
      relatedId
    };
    notificationsCreatedHere.current.add(newNotif.id);
    setNotifications(prev => [newNotif, ...prev]);

    // Persist to the server so the intended recipient actually sees this on
    // their own device/session — previously this only ever updated the
    // current browser's local state, so nobody but the person who triggered
    // it ever saw it. This is deliberately fire-and-forget (not awaited by
    // callers) since a missed notification isn't as critical as a missed
    // order or payment, and addNotification is called from dozens of
    // places throughout the app that shouldn't all need to become async.
    syncSave("NOTIFICATION_CREATE", newNotif).then(result => {
      if (!result?.success) {
        console.error("[addNotification] Failed to persist notification to server:", result?.error);
      }
    });
  };

  // Read / clear used to change only this browser's copy, so everything
  // came back unread (or reappeared) after a reload. Now saved on the
  // server; announcements to "all" are tracked per device.
  const markNotificationAsRead = (notificationId: string) => {
    const n = notifications.find(x => x.id === notificationId);
    notificationsReadHere.current.add(notificationId);
    setNotifications(prev => prev.map(x => x.id === notificationId ? { ...x, read: true } : x));
    if (!n || n.read) return;
    if (n.userId === "all") {
      const s = loadIdSet(ANNOUNCEMENT_READ_KEY); s.add(n.id); saveIdSet(ANNOUNCEMENT_READ_KEY, s);
    } else {
      postJson("/api/notifications/read", { ids: [notificationId] });
    }
  };

  const markAllNotificationsAsRead = (userId: string) => {
    const mine = notifications.filter(n => n.userId === userId || n.userId === "all" || userId === "all");
    mine.forEach(n => notificationsReadHere.current.add(n.id));
    setNotifications(prev => prev.map(n => (n.userId === userId || n.userId === "all" || userId === "all") ? { ...n, read: true } : n));
    const ann = loadIdSet(ANNOUNCEMENT_READ_KEY);
    mine.filter(n => n.userId === "all").forEach(n => ann.add(n.id));
    saveIdSet(ANNOUNCEMENT_READ_KEY, ann);
    if (mine.some(n => n.userId !== "all" && !n.read)) postJson("/api/notifications/read", {});
  };

  const clearAllNotifications = (userId: string) => {
    const mine = notifications.filter(n => n.userId === userId || n.userId === "all" || userId === "all");
    mine.forEach(n => notificationsClearedHere.current.add(n.id));
    setNotifications(prev => prev.filter(n => !(n.userId === userId || n.userId === "all" || userId === "all")));
    const hidden = loadIdSet(ANNOUNCEMENT_HIDDEN_KEY);
    mine.filter(n => n.userId === "all").forEach(n => hidden.add(n.id));
    saveIdSet(ANNOUNCEMENT_HIDDEN_KEY, hidden);
    if (mine.some(n => n.userId !== "all")) postJson("/api/notifications/clear", {});
  };

  const deleteNotification = (notificationId: string) => {
    const n = notifications.find(x => x.id === notificationId);
    notificationsClearedHere.current.add(notificationId);
    setNotifications(prev => prev.filter(x => x.id !== notificationId));
    if (n?.userId === "all") {
      const hidden = loadIdSet(ANNOUNCEMENT_HIDDEN_KEY); hidden.add(n.id); saveIdSet(ANNOUNCEMENT_HIDDEN_KEY, hidden);
    } else if (n) {
      postJson("/api/notifications/clear", { ids: [notificationId] });
    }
  };

  // WALLET SYSTEM MANAGEMENT ACTIONS
  const getUserWalletBalance = (userId: string) => {
    return userBalances[userId] || 0;
  };

  const updateUserWalletBalance = (userId: string, amount: number, type: WalletTransaction["type"], note?: string) => {
    setUserBalances(prev => {
      const current = prev[userId] || 0;
      const next = current + amount;
      return { ...prev, [userId]: Math.max(0, next) };
    });

    const userObj = users.find(u => u.id === userId);
    const userName = userObj ? userObj.name : "System User";
    const newTx: WalletTransaction = {
      id: "tx-" + generateId(),
      userId,
      userName,
      amount,
      type,
      note: note || `${type.charAt(0).toUpperCase() + type.slice(1)} transaction`,
      createdAt: new Date().toISOString()
    };
    setWalletTransactions(prev => [newTx, ...prev]);

    // Role-specific wallet notification
    const direction = amount >= 0 ? "credited with" : "debited by";
    const absAmount = Math.abs(amount);
    addNotification(
      userId,
      amount >= 0 ? "Wallet Credited! 💰" : "Wallet Debited 💸",
      `Your wallet balance has been ${direction} ${currency}${absAmount.toLocaleString()}. Note: ${note || 'System adjustment'}.`,
      "wallet"
    );
  };

  const updateWalletFundingModes = (bankTransfer: boolean, monnify: boolean, paystack: boolean) => {
    setWalletFundingBankTransferEnabled(bankTransfer);
    setWalletFundingMonnifyEnabled(monnify);
    setWalletFundingPaystackEnabled(paystack);
    try {
      localStorage.setItem("fd_funding_bank_transfer", String(bankTransfer));
      localStorage.setItem("fd_funding_monnify", String(monnify));
      localStorage.setItem("fd_funding_paystack", String(paystack));
      syncSave("SYSTEM_SETTING_UPSERT", { key: "walletFundingBankTransferEnabled", value: String(bankTransfer) });
      syncSave("SYSTEM_SETTING_UPSERT", { key: "walletFundingMonnifyEnabled", value: String(monnify) });
      syncSave("SYSTEM_SETTING_UPSERT", { key: "walletFundingPaystackEnabled", value: String(paystack) });
    } catch (e) {
      console.error(e);
    }
  };

  const requestWalletFunding = async (userId: string, amount: number, gateway: "bank_transfer" | "monnify" | "paystack", reference?: string) => {
    const userObj = users.find(u => u.id === userId);
    const userName = userObj ? userObj.name : "System User";
    
    try {
      const token = localStorage.getItem("fd_jwt_token");
      const headers: any = { "Content-Type": "application/json" };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }

      const res = await fetch("/api/wallet/fund", {
        method: "POST",
        headers,
        body: JSON.stringify({ userId, userName, amount, gateway, reference: reference || `OWD-TX-${Math.floor(100000 + Math.random() * 900000)}` })
      });
      const data = await res.json();
      
      if (!data.success) {
        alert(data.error || "Funding request failed");
        return "";
      }

      const txId = data.transactionId;
      const isInstant = gateway === "paystack" || gateway === "monnify";
      const status = isInstant ? "approved" as const : "pending" as const;

      const newTx: WalletTransaction = {
        id: txId,
        userId,
        userName,
        amount,
        type: "deposit",
        note: `Wallet recharge via ${gateway === "bank_transfer" ? "Local Bank Transfer" : gateway === "paystack" ? "Paystack Gateway" : "Monnify Gateway"}`,
        createdAt: new Date().toISOString(),
        status,
        gateway,
        reference: reference || `OWD-TX-${Math.floor(100000 + Math.random() * 900000)}`
      };

      setWalletTransactions(prev => [newTx, ...prev]);

      if (isInstant) {
        setUserBalances(prev => {
          const current = prev[userId] || 0;
          return { ...prev, [userId]: current + amount };
        });

        addNotification(
          userId,
          "Wallet Funded! 💰",
          `Your wallet balance has been credited with ${currency}${amount.toLocaleString()} via ${gateway === "paystack" ? "Paystack" : "Monnify"}.`,
          "wallet"
        );
      } else {
        const allAdmins = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
        allAdmins.forEach(admin => addNotification(
          admin.id,
          "Pending Wallet Funding Request ⏳",
          `User ${userName} submitted a wallet funding request of ${currency}${amount.toLocaleString()} via Bank Transfer. Reference: ${newTx.reference}. Approval required!`,
          "wallet",
          txId
        ));
        addNotification(
          "admin",
          "New Funding Request 💰",
          `User ${userName} submitted a wallet funding request of ${currency}${amount.toLocaleString()} via Bank Transfer.`,
          "wallet"
        );
      }

      return txId;
    } catch (error) {
      console.error("Wallet funding failed:", error);
      return "";
    }
  };

  const approveWalletFunding = (transactionId: string) => {
    setWalletTransactions(prev => {
      const targetTx = prev.find(t => t.id === transactionId);
      if (!targetTx || targetTx.status !== "pending") return prev;

      const userId = targetTx.userId;
      const amount = targetTx.amount;

      // Credit balance
      setUserBalances(curr => {
        const current = curr[userId] || 0;
        return { ...curr, [userId]: current + amount };
      });

      // Notify user
      addNotification(
        userId,
        "Wallet Credited! 💰",
        `Your wallet funding request of ${currency}${amount.toLocaleString()} has been APPROVED and credited to your available balance!`,
        "wallet"
      );

      // Notify admin
      addNotification(
        "admin",
        "Funding Request Approved ✅",
        `Funding request ${targetTx.reference} for ${targetTx.userName} (${currency}${amount.toLocaleString()}) has been approved.`,
        "wallet"
      );

      return prev.map(t => t.id === transactionId ? { ...t, status: "approved" as const } : t);
    });
  };

  const declineWalletFunding = (transactionId: string) => {
    setWalletTransactions(prev => {
      const targetTx = prev.find(t => t.id === transactionId);
      if (!targetTx || targetTx.status !== "pending") return prev;

      const userId = targetTx.userId;
      const amount = targetTx.amount;

      // Notify user
      addNotification(
        userId,
        "Wallet Funding Declined ❌",
        `Your wallet funding request of ${currency}${amount.toLocaleString()} has been declined. Please contact support if this is an error.`,
        "wallet"
      );

      // Notify admin
      addNotification(
        "admin",
        "Funding Request Declined ❌",
        `Funding request ${targetTx.reference} for ${targetTx.userName} (${currency}${amount.toLocaleString()}) was declined.`,
        "wallet"
      );

      return prev.map(t => t.id === transactionId ? { ...t, status: "declined" as const } : t);
    });
  };

  // VENDOR ACTIONS
  const updateVendorOrder = async (
    orderId: string,
    status: OrderStatus,
    extra?: { verifiedBy?: string; verifiedAt?: string; rejectedBy?: string; rejectedAt?: string; rejectionReason?: string }
  ): Promise<{ success: boolean; error?: string }> => {
    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };

    const candidateOrder = { ...orderToUpdate, status, ...extra };

    const result = await syncSave("ORDER_UPSERT", candidateOrder);
    if (!result?.success) {
      console.error(`[updateVendorOrder] Failed to update order ${orderId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to update the order. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : candidateOrder;
    const updatedOrders = orders.map(o => (o.id === orderId ? confirmedOrder : o));
    setOrders(updatedOrders);

    // Notify Customer about status change
    if (extra?.rejectionReason) {
      // Payment verification was rejected — this is the case that was
      // previously silent to the customer beyond the generic "status
      // updated" text, which didn't actually explain what happened.
      addNotification(
        orderToUpdate.customerId,
        `Payment Rejected — Order #${orderId}`,
        `Your payment for order #${orderId} at ${orderToUpdate.vendorName} was rejected. Reason: ${extra.rejectionReason}. Please upload a valid replacement receipt to continue.`,
        "order",
        orderId
      );
    } else if (extra?.verifiedBy) {
      addNotification(
        orderToUpdate.customerId,
        `Payment Verified — Order #${orderId}`,
        `Your payment for order #${orderId} at ${orderToUpdate.vendorName} has been verified. Your order is now being processed.`,
        "order",
        orderId
      );
    } else {
      let statusText = status as string;
      if (status === "preparing") statusText = "is being prepared 🍳";
      else if (status === "ready") statusText = "is ready for delivery! 📦";
      else if (status === "delivered") statusText = "has been completed! 🎉";
      else if (status === "cancelled") statusText = "has been cancelled. ❌";

      addNotification(
        orderToUpdate.customerId,
        `Order Update: ${orderToUpdate.vendorName}`,
        `Your order #${orderId} from ${orderToUpdate.vendorName} ${statusText}.`,
        "order",
        orderId
      );
    }

    // Notify Admin about status change
    const allAdminsForStatus = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
    allAdminsForStatus.forEach(admin => addNotification(
      admin.id,
      `Order #${orderId} Updated`,
      `Order #${orderId} status has been updated to ${status} by ${orderToUpdate.vendorName}.`,
      "order",
      orderId
    ));

    return { success: true };
  };

  const resubmitOrderReceipt = async (orderId: string, receiptDataUrl: string): Promise<{ success: boolean; error?: string }> => {
    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };

    // Backend requires paymentReceiptUrl to be explicitly present (not
    // undefined) to recognize this as the customer's own legitimate
    // re-upload while the order is locked awaiting verification — see the
    // isCustomerUploadingReceipt check server-side.
    const candidateOrder = { ...orderToUpdate, paymentReceiptUrl: receiptDataUrl };

    const result = await syncSave("ORDER_UPSERT", candidateOrder);
    if (!result?.success) {
      console.error(`[resubmitOrderReceipt] Failed to resubmit receipt for order ${orderId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to upload your receipt. Please check your connection and try again." };
    }

    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : candidateOrder;
    const updatedOrders = orders.map(o => (o.id === orderId ? confirmedOrder : o));
    setOrders(updatedOrders);

    // Let admin know a corrected receipt is waiting for review again.
    const allAdmins = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
    allAdmins.forEach(admin => {
      addNotification(
        admin.id,
        "Receipt Resubmitted",
        `${orderToUpdate.customerName} uploaded a new payment receipt for order #${orderId}. Ready for re-review.`,
        "order",
        orderId
      );
    });

    return { success: true };
  };

  const addProduct = async (product: Omit<Product, "id" | "createdAt">): Promise<{ success: boolean; error?: string }> => {
    const newProduct: Product = {
      ...product,
      id: "p-" + generateId(),
      createdAt: new Date().toISOString()
    };

    const result = await syncSave("PRODUCT_UPSERT", newProduct);
    if (!result?.success) {
      console.error("[addProduct] Failed to add product:", result?.error);
      return { success: false, error: result?.error || "Failed to add the product. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedProduct = result.product ? { ...newProduct, ...result.product } : newProduct;
    const newProducts = [...products, confirmedProduct];
    setProducts(newProducts);

    return { success: true };
  };

  const updateProduct = async (updatedProduct: Product): Promise<{ success: boolean; error?: string }> => {
    const result = await syncSave("PRODUCT_UPSERT", updatedProduct);
    if (!result?.success) {
      console.error("[updateProduct] Failed to update product:", result?.error);
      return { success: false, error: result?.error || "Failed to save the product. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedProduct = result.product ? { ...updatedProduct, ...result.product } : updatedProduct;
    const newProducts = products.map(p => p.id === confirmedProduct.id ? confirmedProduct : p);
    setProducts(newProducts);

    return { success: true };
  };

  const deleteProduct = async (productId: string): Promise<{ success: boolean; error?: string }> => {
    const result = await syncSave("PRODUCT_DELETE", { id: productId });
    if (!result?.success) {
      console.error("[deleteProduct] Failed to delete product:", result?.error);
      return { success: false, error: result?.error || "Failed to delete the product. Please check your connection and try again." };
    }

    const newProducts = products.filter(p => p.id !== productId);
    setProducts(newProducts);

    return { success: true };
  };

  const updateVendorProfile = async (profileData: Partial<Vendor>): Promise<{ success: boolean; error?: string }> => {
    if (!currentVendor) return { success: false, error: "No vendor profile found" };
    const candidateVendor = { ...currentVendor, ...profileData };

    const result = await syncSave("VENDOR_UPSERT", candidateVendor);
    if (!result?.success) {
      console.error("[updateVendorProfile] Failed to update vendor profile:", result?.error);
      return { success: false, error: result?.error || "Failed to save your changes. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedVendor = result.vendor ? { ...currentVendor, ...result.vendor } : candidateVendor;
    const updatedVendors = vendors.map(v => v.id === currentVendor.id ? confirmedVendor : v);
    setVendors(updatedVendors);
    setCurrentVendor(confirmedVendor);

    return { success: true };
  };

  // RIDER ACTIONS
  const acceptDelivery = async (orderId: string, riderId: string): Promise<{ success: boolean; error?: string }> => {
    const rider = riders.find(r => r.id === riderId);
    if (!rider) return { success: false, error: "Rider not found" };

    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };

    const candidateOrder = {
      ...orderToUpdate,
      riderId,
      riderName: rider.name,
      status: "out_for_delivery" as OrderStatus,
    };

    const result = await syncSave("ORDER_UPSERT", candidateOrder);
    if (!result?.success) {
      console.error(`[acceptDelivery] Failed to assign rider to order ${orderId}:`, result?.error);
      // Taken by someone else / not ready: update the board right away.
      refreshOrders();
      return { success: false, error: result?.error || "Failed to accept the delivery. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : candidateOrder;
    const updatedOrders = orders.map(o => (o.id === orderId ? confirmedOrder : o));
    setOrders(updatedOrders);

    // Trigger customer notification
    addNotification(
      orderToUpdate.customerId,
      "Rider Assigned! 🚴",
      `Rider ${rider.name} has accepted your order #${orderId} and is out for delivery!`,
      "delivery",
      orderId
    );

    // Notify vendor as well
    const vendorObj = vendors.find(v => v.id === orderToUpdate.vendorId);
    if (vendorObj && vendorObj.userId) {
      addNotification(
        vendorObj.userId,
        "Rider Assigned to Delivery 🚴",
        `Rider ${rider.name} has accepted order #${orderId} for delivery.`,
        "delivery",
        orderId
      );
    }

    // Notify Admin
    const allAdminsForAssignment = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
    allAdminsForAssignment.forEach(admin => addNotification(
      admin.id,
      "Rider Assigned to Order",
      `Rider ${rider.name} has accepted delivery for order #${orderId}.`,
      "delivery",
      orderId
    ));

    return { success: true };
  };

  // Proof of delivery: the rider types the customer's code and attaches a
  // photo. The server checks the code -- the rider's app never sees it.
  const confirmDeliveryWithCode = async (orderId: string, code: string, photoDataUrl: string): Promise<{ success: boolean; error?: string; attemptsLeft?: number; locked?: boolean }> => {
    const orderToUpdate = orders.find(o => o.id === orderId);
    const token = localStorage.getItem("fd_jwt_token");
    if (!token) return { success: false, error: "Your session has expired. Please log in again." };

    // Best-effort drop-off location for the audit log (never blocks).
    const coords = await new Promise<{ lat?: number; lng?: number }>((resolve) => {
      if (!("geolocation" in navigator)) return resolve({});
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve({}),
        { enableHighAccuracy: true, timeout: 5000, maximumAge: 60000 }
      );
    });

    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/confirm-delivery`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Auth-Token": token },
        body: JSON.stringify({ code, photo: photoDataUrl, ...coords }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        return { success: false, error: data.error || "Could not confirm the delivery.", attemptsLeft: data.attemptsLeft, locked: data.locked };
      }

      const confirmed = data.order ? { ...(orderToUpdate || {}), ...data.order } : { ...(orderToUpdate as Order), status: "delivered" as OrderStatus };
      setOrders(prev => prev.map(o => (o.id === orderId ? confirmed : o)));

      if (orderToUpdate && !data.alreadyDelivered) {
        addNotification(orderToUpdate.customerId, "Order Delivered! 🍲🎉", `Your order #${orderId} from ${orderToUpdate.vendorName} has been delivered. Enjoy your meal!`, "delivery", orderId);
        const vObj = vendors.find(v => v.id === orderToUpdate.vendorId);
        if (vObj && vObj.userId) {
          addNotification(vObj.userId, "Delivery Confirmed! 💸", `Order #${orderId} was delivered by ${orderToUpdate.riderName || "Rider"} and confirmed with the customer's code.`, "delivery", orderId);
        }
        users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin")).forEach(admin =>
          addNotification(admin.id, "Order Completed", `Order #${orderId} from ${orderToUpdate.vendorName} was delivered by ${orderToUpdate.riderName || "Rider"} (code confirmed).`, "delivery", orderId)
        );
      }
      return { success: true };
    } catch {
      return { success: false, error: "Network problem. Check your data connection and try again." };
    }
  };

  // Customer side: fetch the 4-digit code to give the rider at the door.
  const getDeliveryCode = async (orderId: string): Promise<string | null> => {
    const token = localStorage.getItem("fd_jwt_token");
    if (!token) return null;
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/delivery-code`, {
        headers: { Authorization: `Bearer ${token}`, "X-Auth-Token": token },
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.code || null;
    } catch {
      return null;
    }
  };

  const updateDeliveryStatus = async (orderId: string, status: OrderStatus): Promise<{ success: boolean; error?: string }> => {
    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };

    const candidateOrder = { ...orderToUpdate, status };

    const result = await syncSave("ORDER_UPSERT", candidateOrder);
    if (!result?.success) {
      console.error(`[updateDeliveryStatus] Failed to update order ${orderId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to update the delivery status. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : candidateOrder;
    const updatedOrders = orders.map(o => (o.id === orderId ? confirmedOrder : o));
    setOrders(updatedOrders);

    if (status === "delivered") {
      // Notify customer
      addNotification(
        orderToUpdate.customerId,
        "Order Delivered! 🍲🎉",
        `Your order #${orderId} from ${orderToUpdate.vendorName} has been delivered. Enjoy your meal!`,
        "delivery",
        orderId
      );
      // Notify vendor
      const vObj = vendors.find(v => v.id === orderToUpdate.vendorId);
      if (vObj && vObj.userId) {
        addNotification(
          vObj.userId,
          "Delivery Confirmed! 💸",
          `Order #${orderId} has been successfully delivered by ${orderToUpdate.riderName || 'Rider'}. Payout processed.`,
          "delivery",
          orderId
        );
      }
      // Notify Admin
      const allAdminsForCompletion = users.filter(u => u.roles?.includes("admin") || u.roles?.includes("super_admin"));
      allAdminsForCompletion.forEach(admin => addNotification(
        admin.id,
        "Order Completed",
        `Order #${orderId} from ${orderToUpdate.vendorName} has been successfully delivered by ${orderToUpdate.riderName || 'Rider'}.`,
        "delivery",
        orderId
      ));
    } else {
      // General status update
      addNotification(
        orderToUpdate.customerId,
        "Delivery Status Update",
        `Your delivery for order #${orderId} is now: ${status.replace(/_/g, " ")}.`,
        "delivery",
        orderId
      );
    }

    return { success: true };
  };

  const mergeOrdersIntoContext = (incomingOrders: Order[]) => {
    setOrders(prev => {
      const byId = new Map(prev.map(o => [o.id, o]));
      for (const incoming of incomingOrders) {
        if (!incoming?.id) continue;
        // Merge rather than replace: a live update that leaves fields out
        // (e.g. no items) used to wipe them, making the order vanish from
        // the customer's screen until a reload brought the full copy back.
        const existing = byId.get(incoming.id) as Order | undefined;
        const items = Array.isArray(incoming.items) ? incoming.items : (existing?.items || []);
        byId.set(incoming.id, { ...(existing || {}), ...incoming, items } as Order);
      }
      return Array.from(byId.values());
    });
  };

  const refreshOrders = async (): Promise<boolean> => {
    try {
      const res = await fetch("/api/sync/load", { headers: apiHeaders() });
      if (!res.ok) return false;
      const data = await res.json();
      if (Array.isArray(data.orders)) mergeOrdersIntoContext(data.orders);
      return true;
    } catch {
      return false;
    }
  };

  const mergeUsersIntoContext = (incomingUsers: User[]) => {
    setUsers(prev => {
      const byId = new Map(prev.map(u => [u.id, u]));
      for (const incoming of incomingUsers) {
        byId.set(incoming.id, incoming);
      }
      return Array.from(byId.values());
    });
  };

  /**
   * On-demand fetches for admin pages that need the full orders/users
   * dataset -- these used to be bundled into every single app load
   * regardless of which page someone was on. Each of these is called
   * only when the specific page that needs it actually mounts, and
   * merges the result into the shared context rather than replacing it,
   * so nothing that already reads from `orders`/`users` elsewhere loses
   * data it was already relying on.
   */
  // Fetches only the current session's own orders -- no admin permission
  // required, works for any logged-in role. Needed specifically because
  // an admin/employee session doesn't get `orders` populated by the
  // general app-load fetch (that's tenant-isolated to non-admin sessions
  // only), so without this, an admin/employee account that also places
  // real orders of their own would never see them on their own "My
  // Orders" page -- a completely different, unrelated need from
  // fetchFullOrders above, which is gated by manage_orders and returns
  // everyone's orders for the actual admin dashboards.
  const fetchMyOrders = async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const token = localStorage.getItem("fd_jwt_token");
      const headers: any = {};
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }
      const res = await fetch("/api/my-orders", { headers });
      const data = await res.json();
      if (!res.ok) return { success: false, error: data.error || "Failed to load your orders." };
      mergeOrdersIntoContext(data.orders || []);
      return { success: true };
    } catch (err) {
      console.error("[fetchMyOrders] Failed:", err);
      return { success: false, error: "Failed to load your orders. Please check your connection." };
    }
  };

  const fetchFullOrders = async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const token = localStorage.getItem("fd_jwt_token");
      const headers: any = {};
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }
      const res = await fetch("/api/admin/orders-full", { headers });
      const data = await res.json();
      if (!res.ok) return { success: false, error: data.error || "Failed to load orders." };
      mergeOrdersIntoContext(data.orders || []);
      return { success: true };
    } catch (err) {
      console.error("[fetchFullOrders] Failed:", err);
      return { success: false, error: "Failed to load orders. Please check your connection." };
    }
  };

  const fetchDeliveredOrders = async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const token = localStorage.getItem("fd_jwt_token");
      const headers: any = {};
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }
      const res = await fetch("/api/admin/orders-delivered", { headers });
      const data = await res.json();
      if (!res.ok) return { success: false, error: data.error || "Failed to load orders." };
      mergeOrdersIntoContext(data.orders || []);
      return { success: true };
    } catch (err) {
      console.error("[fetchDeliveredOrders] Failed:", err);
      return { success: false, error: "Failed to load orders. Please check your connection." };
    }
  };

  const fetchFullUsers = async (): Promise<{ success: boolean; error?: string }> => {
    try {
      const token = localStorage.getItem("fd_jwt_token");
      const headers: any = {};
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
        headers["X-Auth-Token"] = token;
      }
      const res = await fetch("/api/admin/users-full", { headers });
      const data = await res.json();
      if (!res.ok) return { success: false, error: data.error || "Failed to load users." };
      mergeUsersIntoContext(data.users || []);
      return { success: true };
    } catch (err) {
      console.error("[fetchFullUsers] Failed:", err);
      return { success: false, error: "Failed to load users. Please check your connection." };
    }
  };

  const reopenCancelledOrder = async (orderId: string, reason: string): Promise<{ success: boolean; error?: string }> => {
    const trimmedReason = reason.trim();
    if (!trimmedReason) return { success: false, error: "A reason is required to reopen a cancelled order." };

    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };
    if (orderToUpdate.status !== "cancelled") return { success: false, error: "Only cancelled orders can be reopened." };

    const result = await syncSave("ORDER_REOPEN", { orderId, reason: trimmedReason });
    if (!result?.success) {
      console.error(`[reopenCancelledOrder] Failed to reopen order ${orderId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to reopen the order. Please check your connection and try again." };
    }

    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : { ...orderToUpdate, status: "pending" as OrderStatus };
    setOrders(orders.map(o => (o.id === orderId ? confirmedOrder : o)));

    return { success: true };
  };

  const updateOrderPayoutStatus = async (orderId: string, type: "rider" | "vendor", status: "pending" | "paid"): Promise<{ success: boolean; error?: string }> => {
    const orderToUpdate = orders.find(o => o.id === orderId);
    if (!orderToUpdate) return { success: false, error: "Order not found" };

    const candidateOrder = type === "rider"
      ? { ...orderToUpdate, riderPayoutStatus: status }
      : { ...orderToUpdate, vendorPayoutStatus: status };

    const result = await syncSave("ORDER_UPSERT", candidateOrder);
    if (!result?.success) {
      console.error(`[updateOrderPayoutStatus] Failed to update ${type} payout for order ${orderId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to update the payout status. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedOrder = result.order ? { ...orderToUpdate, ...result.order } : candidateOrder;
    const updatedOrders = orders.map(o => (o.id === orderId ? confirmedOrder : o));
    setOrders(updatedOrders);

    return { success: true };
  };

  const updateRiderProfile = async (profileData: Partial<Rider>): Promise<{ success: boolean; error?: string }> => {
    if (!currentRider) return { success: false, error: "No rider profile found" };
    const candidateRider = { ...currentRider, ...profileData };

    const result = await syncSave("RIDER_UPSERT", candidateRider);
    if (!result?.success) {
      console.error("[updateRiderProfile] Failed to update rider profile:", result?.error);
      return { success: false, error: result?.error || "Failed to save your changes. Please check your connection and try again." };
    }

    // Trust what the server actually confirmed/saved over our own optimistic copy.
    const confirmedRider = result.rider ? { ...currentRider, ...result.rider } : candidateRider;
    const updatedRiders = riders.map(r => r.id === currentRider.id ? confirmedRider : r);
    setRiders(updatedRiders);
    setCurrentRider(confirmedRider);

    return { success: true };
  };

  // ADMIN ACTIONS
  const toggleVendorStatus = async (vendorId: string, status: Vendor["status"], reason?: string) => {
    const previousVendor = vendors.find(v => v.id === vendorId);
    const updatedVendors = vendors.map(v => v.id === vendorId ? { ...v, status } : v);
    // Wait for the actual status change to be fully saved and confirmed
    // before doing anything else. Previously the audit log entry was fired
    // immediately afterward without waiting — if that second, smaller
    // request happened to reach the server and trigger a data refresh
    // before this larger one had actually landed, the refresh would fetch
    // the still-old status and visibly revert it back on screen.
    await persistVendors(updatedVendors);

    // Audit trail: record exactly what happened, who did it (verified
    // server-side from the admin's real token, not client-asserted), and
    // why — right at the moment the action is taken, since this is the
    // one place we reliably know all three.
    if (previousVendor && previousVendor.status !== status) {
      const wasReactivation = status === "approved" && (previousVendor.status === "suspended" || previousVendor.status === "rejected");
      const action = wasReactivation
        ? "REACTIVATE_VENDOR"
        : status === "approved" ? "APPROVE_VENDOR"
        : status === "rejected" ? "REJECT_VENDOR"
        : status === "suspended" ? "SUSPEND_VENDOR"
        : "UPDATE_VENDOR_STATUS";
      await syncSave("AUDIT_LOG_CREATE", {
        action,
        resource: vendorId,
        details: `Vendor "${previousVendor.name}" status changed from ${previousVendor.status} to ${status}.${reason ? ` Reason: ${reason}` : ""}`,
      });
    }

    if (status === "approved") {
      const vendorObj = vendors.find(v => v.id === vendorId);
      if (vendorObj && vendorObj.userId) {
        const existingUser = users.find(u => u.id === vendorObj.userId);
        if (existingUser) {
          const currentRoles = existingUser.roles || [existingUser.role];
          const updatedRoles = currentRoles.includes("vendor") ? currentRoles : [...currentRoles, "vendor" as UserRole];
          const updatedUser = { ...existingUser, roles: updatedRoles };
          if (currentUser && currentUser.id === existingUser.id) {
            const updatedSession = { ...currentUser, roles: updatedRoles };
            setCurrentUser(updatedSession);
            localStorage.setItem("fd_session_user", JSON.stringify(updatedSession));
          }
          syncSave("USER_UPSERT", updatedUser);
          setUsers(prev => prev.map(u => (u.id === updatedUser.id ? updatedUser : u)));
        }

        addNotification(
          vendorObj.userId,
          "Vendor Account Approved! 🏪🎉",
          `Congratulations! Your vendor profile for '${vendorObj.name}' has been approved. You can now switch to the Vendor dashboard!`,
          "system"
        );
      }
    }
  };

  const toggleRiderStatus = async (riderId: string, status: Rider["status"], reason?: string) => {
    const previousRider = riders.find(r => r.id === riderId);
    const updatedRiders = riders.map(r => r.id === riderId ? { ...r, status } : r);
    await persistRiders(updatedRiders);

    if (previousRider && previousRider.status !== status) {
      const wasReactivation = status === "approved" && (previousRider.status === "suspended" || previousRider.status === "rejected");
      const action = wasReactivation
        ? "REACTIVATE_RIDER"
        : status === "approved" ? "APPROVE_RIDER"
        : status === "rejected" ? "REJECT_RIDER"
        : status === "suspended" ? "SUSPEND_RIDER"
        : "UPDATE_RIDER_STATUS";
      await syncSave("AUDIT_LOG_CREATE", {
        action,
        resource: riderId,
        details: `Rider "${previousRider.name}" status changed from ${previousRider.status} to ${status}.${reason ? ` Reason: ${reason}` : ""}`,
      });
    }

    if (status === "approved") {
      const riderObj = riders.find(r => r.id === riderId);
      if (riderObj && riderObj.userId) {
        const existingUser = users.find(u => u.id === riderObj.userId);
        if (existingUser) {
          const currentRoles = existingUser.roles || [existingUser.role];
          const updatedRoles = currentRoles.includes("rider") ? currentRoles : [...currentRoles, "rider" as UserRole];
          const updatedUser = { ...existingUser, roles: updatedRoles };
          if (currentUser && currentUser.id === existingUser.id) {
            const updatedSession = { ...currentUser, roles: updatedRoles };
            setCurrentUser(updatedSession);
            localStorage.setItem("fd_session_user", JSON.stringify(updatedSession));
          }
          syncSave("USER_UPSERT", updatedUser);
          setUsers(prev => prev.map(u => (u.id === updatedUser.id ? updatedUser : u)));
        }

        addNotification(
          riderObj.userId,
          "Rider Account Approved! 🚴🎉",
          `Congratulations! Your rider profile has been approved. You can now switch to the Rider dashboard!`,
          "system"
        );
      }
    }
  };

  const deleteUser = async (userId: string): Promise<{ success: boolean; error?: string }> => {
    // Previously this called persistUsers/persistVendors/persistRiders,
    // which all use bulk-replace (upsert only, never delete rows absent
    // from the payload) -- meaning nothing was actually removed from the
    // database. The user/vendor/rider would reappear on the next reload.
    // A real USER_DELETE endpoint already existed server-side; this just
    // wasn't using it.
    const result = await syncSave("USER_DELETE", { id: userId });
    if (!result?.success) {
      console.error(`[deleteUser] Failed to delete user ${userId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to delete this user. Please try again." };
    }

    setUsers(prev => prev.filter(u => u.id !== userId));
    // If this succeeded, the server has already confirmed this user
    // owned no vendor/rider profile (that's blocked with a clear error
    // instead) -- nothing else needs updating locally.

    return { success: true };
  };

  const suspendUser = async (userId: string, reason: string): Promise<{ success: boolean; error?: string }> => {
    const trimmedReason = reason.trim();
    if (!trimmedReason) return { success: false, error: "A reason is required to suspend an account." };

    const result = await syncSave("USER_SUSPEND", { id: userId, reason: trimmedReason });
    if (!result?.success) {
      console.error(`[suspendUser] Failed to suspend user ${userId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to suspend this account. Please try again." };
    }

    setUsers(prev => prev.map(u => (u.id === userId ? { ...u, isSuspended: true, suspendedReason: trimmedReason } : u)));
    return { success: true };
  };

  const reinstateUser = async (userId: string): Promise<{ success: boolean; error?: string }> => {
    const result = await syncSave("USER_REINSTATE", { id: userId });
    if (!result?.success) {
      console.error(`[reinstateUser] Failed to reinstate user ${userId}:`, result?.error);
      return { success: false, error: result?.error || "Failed to reinstate this account. Please try again." };
    }

    setUsers(prev => prev.map(u => (u.id === userId ? { ...u, isSuspended: false, suspendedReason: undefined } : u)));
    return { success: true };
  };

  const adminUpdateVendor = async (vendorId: string, updatedFields: Partial<Vendor>): Promise<{ success: boolean; error?: string }> => {
    const existingVendor = vendors.find(v => v.id === vendorId);
    if (!existingVendor) return { success: false, error: "Vendor not found" };

    // Single-record update only -- this used to go through persistVendors,
    // which sends the admin's ENTIRE local vendor list via bulk replace.
    // If that local list was even slightly stale (another admin suspended
    // a vendor moments ago, for instance), saving an unrelated edit here
    // would silently overwrite every other vendor's status with whatever
    // stale copy this browser was holding -- which is exactly how a
    // just-suspended vendor could end up looking "approved" again with no
    // one having touched it. Same fix pattern already used for delivery
    // zones earlier this session.
    const candidateVendor = { ...existingVendor, ...updatedFields };
    const result = await syncSave("VENDOR_UPSERT", candidateVendor);
    if (!result?.success) {
      console.error("[adminUpdateVendor] Failed to update vendor:", result?.error);
      return { success: false, error: result?.error || "Failed to save changes. Please check your connection and try again." };
    }

    const confirmedVendor = result.vendor ? { ...existingVendor, ...result.vendor } : candidateVendor;
    setVendors(vendors.map(v => v.id === vendorId ? confirmedVendor : v));
    return { success: true };
  };

  const adminCreateOrder = (order: Order) => {
    persistOrders([order, ...orders]);
  };

  const adminCreateUser = async (
    name: string,
    email: string,
    phone: string,
    role: UserRole,
    extra?: { businessName?: string; cuisine?: string; vehicleType?: string; pin?: string; roles?: UserRole[] }
  ): Promise<{ success: boolean; error?: string }> => {
    const cleansedEmail = email.trim().toLowerCase();
    // Checks the server, not the local users array -- that array can be
    // incomplete depending on which pages have loaded their own data, so
    // relying on it here could let a genuine duplicate slip through
    // undetected if the admin's session happened to be missing that
    // particular user at the moment of the check.
    const checkResult = await checkUser(cleansedEmail);
    if (checkResult?.exists) {
      return { success: false, error: "An account with this email already exists." };
    }

    const newUserId = generateId();
    const userRoles = extra?.roles || [role];
    if (!userRoles.includes("customer")) {
      userRoles.unshift("customer");
    }
    const newUser: User = {
      id: newUserId,
      email: cleansedEmail,
      name,
      phone,
      role: userRoles.includes(role) ? role : (userRoles[userRoles.length - 1] || "customer"),
      roles: userRoles,
      pin: extra?.pin || "1234",
      createdAt: new Date().toISOString()
    };

    syncSave("USER_UPSERT", newUser);
    setUsers(prev => [...prev, newUser]);

    // If roles list includes employee, register an employee profile as well
    if (userRoles.includes("employee")) {
      const newEmp: Employee = {
        id: newUserId,
        name: name,
        email: cleansedEmail,
        phone: phone,
        department: "support",
        status: "active",
        permissions: ["manage_orders"],
        createdAt: new Date().toISOString()
      };
      const updated = [...employees, newEmp];
      setEmployees(updated);
      syncSave("EMPLOYEES_BULK", updated);
    }

    // If roles list includes vendor, register a vendor profile as well
    if (userRoles.includes("vendor")) {
      const newVendor: Vendor = {
        id: "v-" + generateId(),
        userId: newUserId,
        name: extra?.businessName || `${name}'s Eatery`,
        description: `Freshly prepared ${extra?.cuisine || "delicious"} food.`,
        cuisine: "N/A", // Deprecated field
        category: extra?.cuisine || "restaurant",
        image: "/images/chicken.jpg",
        rating: 5.0,
        address: "Food Street Market, District 1",
        status: "approved",
        createdAt: new Date().toISOString()
      };
      const updatedVendors = [...vendors, newVendor];
      persistVendors(updatedVendors);
    } 

    // If roles list includes rider, register a rider profile
    if (userRoles.includes("rider")) {
      const vType = (extra?.vehicleType || "motorcycle") as Rider["vehicleType"];
      const newRider: Rider = {
        id: "r-" + generateId(),
        userId: newUserId,
        name,
        phone,
        vehicleType: vType,
        status: "approved",
        isAvailable: true,
        createdAt: new Date().toISOString()
      };
      const updatedRiders = [...riders, newRider];
      persistRiders(updatedRiders);
    }

    return { success: true };
  };

  const adminUpdateUserRole = (userId: string, role: UserRole) => {
    const existingUser = users.find(u => u.id === userId);
    if (!existingUser) return;

    const currentRoles = existingUser.roles || [existingUser.role];
    const updatedRoles = currentRoles.includes(role) ? currentRoles : [...currentRoles, role];
    const updatedUser = { ...existingUser, role, roles: updatedRoles };
    if (currentUser && currentUser.id === userId) {
      const updatedSession = { ...currentUser, role, roles: updatedRoles };
      setCurrentUser(updatedSession);
      localStorage.setItem("fd_session_user", JSON.stringify(updatedSession));
    }
    syncSave("USER_UPSERT", updatedUser);
    setUsers(prev => prev.map(u => (u.id === userId ? updatedUser : u)));

    const targetUser = updatedUser;
    if (targetUser) {
      if (role === "vendor" && !vendors.some(v => v.userId === userId)) {
        const newVendor: Vendor = {
          id: "v-" + generateId(),
          userId,
          name: `${targetUser.name}'s Eatery`,
          description: "Premium platform vendor.",
          cuisine: "N/A", // Deprecated field
          category: "restaurant",
          image: "/images/pizza.jpg",
          rating: 5.0,
          address: "Kwara Delivery Zone",
          status: "approved",
          createdAt: new Date().toISOString()
        };
        persistVendors([...vendors, newVendor]);
      } else if (role === "rider" && !riders.some(r => r.userId === userId)) {
        const newRider: Rider = {
          id: "r-" + generateId(),
          userId,
          name: targetUser.name,
          phone: targetUser.phone,
          vehicleType: "motorcycle",
          status: "approved",
          isAvailable: true,
          createdAt: new Date().toISOString()
        };
        persistRiders([...riders, newRider]);
      } else if (role === "employee" && !employees.some(emp => emp.id === userId)) {
        const newEmp: Employee = {
          id: userId,
          name: targetUser.name,
          email: targetUser.email,
          phone: targetUser.phone,
          department: "support",
          status: "active",
          permissions: ["manage_orders"],
          createdAt: new Date().toISOString()
        };
        const updated = [...employees, newEmp];
        setEmployees(updated);
        syncSave("EMPLOYEES_BULK", updated);
      }
    }
  };

  const adminUpdateUser = async (
    userId: string,
    fields: { name: string; email: string; phone: string; role: UserRole; pin?: string; roles?: UserRole[] },
    extra?: { businessName?: string; cuisine?: string; vehicleType?: Rider["vehicleType"] }
  ): Promise<{ success: boolean; error?: string }> => {
    const cleansedEmail = fields.email.trim().toLowerCase();
    // Server-side check, same reasoning as adminCreateUser -- the local
    // users array can be incomplete, which could let a genuine duplicate
    // slip through undetected.
    const checkResult = await checkUser(cleansedEmail);
    if (checkResult?.exists && checkResult.user?.id !== userId) {
      return { success: false, error: "An account with this email already exists." };
    }

    const existingUser = users.find(u => u.id === userId);
    if (!existingUser) {
      return { success: false, error: "User not found" };
    }

    const updatedRoles = fields.roles || existingUser.roles || [fields.role];
    if (!updatedRoles.includes("customer")) {
      updatedRoles.unshift("customer");
    }
    const activeRole = updatedRoles.includes(fields.role) ? fields.role : (updatedRoles[updatedRoles.length - 1] || "customer");
    const updatedUser = {
      ...existingUser,
      name: fields.name.trim(),
      email: cleansedEmail,
      phone: fields.phone.trim(),
      role: activeRole,
      roles: updatedRoles,
      pin: fields.pin !== undefined ? fields.pin : existingUser.pin
    };
    if (currentUser && currentUser.id === userId) {
      const keepCurrentRole = updatedRoles.includes(currentUser.role);
      const newSessionRole = keepCurrentRole ? currentUser.role : activeRole;
      const updatedSession = { ...currentUser, ...updatedUser, role: newSessionRole };
      setCurrentUser(updatedSession);
      localStorage.setItem("fd_session_user", JSON.stringify(updatedSession));
    }

    // This is the actual save -- everything below it (vendor/rider/employee
    // auto-onboarding) is secondary and only makes sense if this succeeded.
    // Previously this was fire-and-forget with its result never checked,
    // so a failed save (permission issue, network error, anything) still
    // showed "success" here and updated local state optimistically --
    // meaning nothing was actually written to the database, and a fresh
    // login for the affected user would correctly show their unchanged,
    // original role, with no obvious explanation why.
    const userSaveResult = await syncSave("USER_UPSERT", updatedUser);
    if (!userSaveResult?.success) {
      return { success: false, error: userSaveResult?.error || "Failed to save the user update. Please check your connection and try again." };
    }

    setUsers(prev => prev.map(u => (u.id === userId ? updatedUser : u)));

    const targetRoles = fields.roles || [fields.role];
    if (!targetRoles.includes("customer")) {
      targetRoles.unshift("customer");
    }

    // If role includes vendor, onboard them automatically if they don't exist, OR update if they do
    if (targetRoles.includes("vendor")) {
      const existingVendor = vendors.find(v => v.userId === userId);
      if (!existingVendor) {
        const newVendor: Vendor = {
          id: "v-" + generateId(),
          userId,
          name: extra?.businessName || `${fields.name.trim()}'s Eatery`,
          description: `Premium platform vendor serving ${extra?.cuisine || "delicious"} food.`,
          cuisine: "N/A", // Deprecated field
          category: extra?.cuisine || "restaurant",
          image: "/images/burger.jpg",
          rating: 5.0,
          address: "Kwara Delivery Zone",
          status: "approved",
          createdAt: new Date().toISOString()
        };
        persistVendors([...vendors, newVendor]);
      } else if (extra?.businessName || extra?.cuisine) {
        // Update existing vendor if admin provided new details
        const updatedVendor = {
          ...existingVendor,
          name: extra.businessName || existingVendor.name,
          category: extra.cuisine || existingVendor.category
        };
        persistVendors(vendors.map(v => v.id === existingVendor.id ? updatedVendor : v));
      }
    }
    
    if (targetRoles.includes("rider") && !riders.some(r => r.userId === userId)) {
      const newRider: Rider = {
        id: "r-" + generateId(),
        userId,
        name: fields.name.trim(),
        phone: fields.phone.trim(),
        vehicleType: extra?.vehicleType || "motorcycle",
        status: "approved",
        isAvailable: true,
        createdAt: new Date().toISOString()
      };
      persistRiders([...riders, newRider]);
    }

    // If roles include employee, onboard them automatically if they don't exist
    if (targetRoles.includes("employee") && !employees.some(emp => emp.id === userId)) {
      const newEmp: Employee = {
        id: userId,
        name: fields.name.trim(),
        email: cleansedEmail,
        phone: fields.phone.trim(),
        department: "support",
        status: "active",
        permissions: ["manage_orders"],
        createdAt: new Date().toISOString()
      };
      const updated = [...employees, newEmp];
      setEmployees(updated);
      syncSave("EMPLOYEES_BULK", updated);
    } else if (employees.some(emp => emp.id === userId)) {
      // Sync or remove
      if (!targetRoles.includes("employee")) {
        // Remove employee
        const updated = employees.filter(emp => emp.id !== userId);
        setEmployees(updated);
        syncSave("EMPLOYEES_BULK", updated);
      } else {
        // Sync profile fields
        const updated = employees.map(emp => emp.id === userId ? {
          ...emp,
          name: fields.name.trim(),
          email: cleansedEmail,
          phone: fields.phone.trim()
        } : emp);
        setEmployees(updated);
        syncSave("EMPLOYEES_BULK", updated);
      }
    }

    return { success: true };
  };

  const socketRef = useRef<Socket | null>(null);

  useEffect(() => {
    if (currentUser) {
      // 1. Connect Socket.io
      // The server now decides which private rooms this connection gets,
      // based on this token -- without it, only public broadcasts arrive.
      socketRef.current = io({
        path: "/socket.io",
        auth: (cb: (data: object) => void) => cb({ token: localStorage.getItem("fd_jwt_token") || "" }),
      });
      socketRef.current.emit("join", currentUser.id);

      // The server works out this connection's private rooms from the token
      // when it connects -- so after renewing the token, reconnect.
      const onTokenRenewed = () => {
        const s = socketRef.current;
        if (s) { s.disconnect(); s.connect(); }
      };
      window.addEventListener("fd-token-renewed", onTokenRenewed);
      // Check the token every 6 hours while the app stays open.
      const renewTimer = window.setInterval(() => { ensureFreshToken(); }, 6 * 3600 * 1000);
      (socketRef.current as any).__fdCleanup = () => {
        window.removeEventListener("fd-token-renewed", onTokenRenewed);
        window.clearInterval(renewTimer);
      };
      
      if (currentVendor) {
        socketRef.current.emit("join", currentVendor.id);
      }

      if (currentUser.roles?.includes("admin") || currentUser.roles?.includes("super_admin")) {
        socketRef.current.emit("join", "admin");
      }
      
      // If user is a rider, join the riders room
      if (currentUser.roles?.includes("rider")) {
        socketRef.current.emit("join", "riders");
      }

      socketRef.current.on("new_order", (data) => {
        // Loud beep + toast (the old alert() froze the whole screen).
        const isAdminSession = currentUser?.roles?.includes("admin") || currentUser?.roles?.includes("super_admin");
        notifyUser({
          title: "🛎️ New order received!",
          message: `Order #${data.orderId}${data.order?.customerName ? ` from ${data.order.customerName}` : ""}`,
          kind: "urgent",
          link: isAdminSession ? "/admin/orders" : "/vendor/orders",
        });

        if (data.order) {
          setOrders(prev => {
            if (prev.find(o => o.id === data.order.id)) return prev;
            return [data.order, ...prev];
          });
        }
      });

      // Chat: hand live messages to whichever chat screen/badge is open.
      socketRef.current.on("chat_message", (data: any) => {
        window.dispatchEvent(new CustomEvent("fd-chat-message", { detail: data }));
        // Beep for messages from other people only.
        if (data?.message?.senderId && data.message.senderId !== currentUser?.id) {
          notifyUser({
            title: `💬 ${data.message.senderName || "New message"}`,
            message: String(data.message.body || (data.message.imageUrl ? "📷 Photo" : "")).slice(0, 120),
          });
        }
      });
      // Live rider position for tracking maps.
      socketRef.current.on("rider_location", (data: any) => {
        window.dispatchEvent(new CustomEvent("fd-rider-location", { detail: data }));
      });
      socketRef.current.on("rider_position", (data: any) => {
        window.dispatchEvent(new CustomEvent("fd-rider-position", { detail: data }));
      });
      socketRef.current.on("chat_thread_update", (data: any) => {
        window.dispatchEvent(new CustomEvent("fd-chat-thread-update", { detail: data }));
      });

      socketRef.current.on("new_delivery_job", (data) => {
        notifyUser({
          title: "🛵 New delivery job!",
          message: `${data.vendorName ? data.vendorName + " — " : ""}Order #${data.orderId}. Open your dashboard to take it.`,
          kind: "urgent",
          link: "/rider/dashboard",
        });
      });

      socketRef.current.on("sync_update", (data: { type?: string; payload?: any }) => {
        const { type, payload } = data || {};

        // Previously ANY sync_update -- regardless of type -- triggered a
        // full reload of the entire dataset for every connected client.
        // Since admins are always notified of every order/personal change
        // platform-wide, this meant an admin session was doing a complete
        // re-fetch on essentially every single order update anywhere. The
        // server now sends the actual confirmed record alongside the
        // type, so the most frequent mutation types can just be merged in
        // directly instead. Anything not explicitly handled below falls
        // back to the original full-reload behavior -- safer to
        // over-fetch for an uncommon type than risk silently missing an
        // update.
        if (payload && payload.id) {
          switch (type) {
            case "ORDER_UPSERT":
            case "ORDER_REOPEN":
              mergeOrdersIntoContext([payload]);
              return;
            case "VENDOR_UPSERT":
              setVendors(prev => {
                const exists = prev.some(v => v.id === payload.id);
                return exists ? prev.map(v => (v.id === payload.id ? { ...v, ...payload } : v)) : [...prev, payload];
              });
              return;
            case "PRODUCT_UPSERT":
              setProducts(prev => {
                const exists = prev.some(p => p.id === payload.id);
                return exists ? prev.map(p => (p.id === payload.id ? { ...p, ...payload } : p)) : [...prev, payload];
              });
              return;
            case "PRODUCT_DELETE":
              setProducts(prev => prev.filter(p => p.id !== payload.id));
              return;
            case "USER_UPSERT":
              setUsers(prev => {
                const exists = prev.some(u => u.id === payload.id);
                return exists ? prev.map(u => (u.id === payload.id ? { ...u, ...payload } : u)) : [...prev, payload];
              });
              // Keep the active session in sync if it's this same user's
              // own record being updated (e.g. an admin editing them).
              setCurrentUser(prev => (prev && prev.id === payload.id ? { ...prev, ...payload } : prev));
              return;
            case "RIDER_UPSERT":
              setRiders(prev => {
                const exists = prev.some(r => r.id === payload.id);
                return exists ? prev.map(r => (r.id === payload.id ? { ...r, ...payload } : r)) : [...prev, payload];
              });
              return;
            case "REVIEW_UPSERT":
              setReviews(prev => {
                const exists = prev.some(r => r.id === payload.id);
                return exists ? prev.map(r => (r.id === payload.id ? { ...r, ...payload } : r)) : [...prev, payload];
              });
              return;
            case "NOTIFICATION_CREATE":
              // Only relevant to merge in if it's actually for the person
              // currently using this browser -- the server-side room
              // routing already limits who receives this broadcast, but
              // double-checking here avoids polluting someone else's
              // notification list in the (currently only admin-inclusive)
              // room case.
              if (payload.userId === currentUser?.id || payload.userId === "all") {
                setNotifications(prev => (prev.some(n => n.id === payload.id) ? prev : [payload, ...prev]));
                // Every notification beeps (and shows a toast) when it
                // arrives -- once, and not for ones this browser created.
                if (!notificationsCreatedHere.current.has(payload.id)) {
                  notificationsCreatedHere.current.add(payload.id);
                  notifyUser({ title: payload.title, message: payload.message });
                }
              }
              return;
            case "USER_SAVED_ADDRESS_UPSERT":
              setSavedAddresses(prev => {
                const exists = prev.some(a => a.id === payload.id);
                return exists ? prev.map(a => (a.id === payload.id ? { ...a, ...payload } : a)) : [...prev, payload];
              });
              return;
            case "USER_SAVED_ADDRESS_DELETE":
              setSavedAddresses(prev => prev.filter(a => a.id !== payload.id));
              return;
          }
        }

        window.dispatchEvent(new Event("sync_update_event"));
      });

      // 2. Phone notifications: if the user has already allowed them on
      // this device, (re)register it for this account. Never prompts by
      // itself -- the prompt comes from the "Turn on alerts" banner tap.
      syncPushSubscription();
    }

    return () => {
      if (socketRef.current) {
        (socketRef.current as any).__fdCleanup?.();
        socketRef.current.disconnect();
      }
    };
  // Reconnects only when WHO is logged in actually changes (login, logout,
  // or the vendor identity changing) -- not on [currentUser] as a whole
  // object, which used to mean ANY field update anywhere on the user
  // (wallet balance, a routine profile sync, etc.) recreated this
  // connection from scratch. Each reconnect briefly drops the socket
  // before re-establishing, which is what caused live features relying on
  // it (like order tracking) to intermittently vanish until a manual
  // reload gave a single fresh connection.
  }, [currentUser?.id, currentVendor?.id]);

  return (
    <DatabaseContext.Provider
      value={{
        isInitialLoading,
        initialLoadError,
        retryInitialLoad: () => window.location.reload(),
        currentUser,
        currentVendor,
        currentRider,
        users,
        vendors,
        products,
        orders,
        riders,
        cart,
        refreshOrders,
        categories,
        addProductCategory,
        updateProductCategory,
        deleteProductCategory,
        homepageSections,
        updateHomepageSections,
        collections,
        updateCollections,
        brandLogo,
        updateBrandLogo,
        heroBanner,
        updateHeroBanner,
        availableLocations,
        updateAvailableLocations,
        selectedLocation,
        setSelectedLocation: handleSetSelectedLocation,
        paymentGateways,
        updatePaymentGateways,
        categoryServiceFees,
        updateCategoryServiceFee,
        vendorCategories,
        addVendorCategory,
        removeVendorCategory,
        updateVendorCategory,
        
        // Global Service & Delivery Fees
        globalServiceFeeType,
        globalServiceFeeValue,
        updateGlobalServiceFeeSettings,
        globalFreeDelivery,
        updateGlobalFreeDelivery,
        maintenanceMode,
        updateMaintenanceMode,
        maintenanceMessage,
        updateMaintenanceMessage,
        popupEnabled,
        popupMessage,
        popupImage,
        popupLinkUrl,
        popupLinkLabel,
        popupFrequency,
        popupFrequencyDays,
        popupAudience,
        popupVersion,
        savePopupSettings,
        batchDeliverySystemEnabled,
        updateBatchDeliverySystemEnabled,
        batchDeliveryTimes,
        updateBatchDeliveryTimes,
        batchCutoffMinutes,
        updateBatchCutoffMinutes,
        batchCategoryCutoffs,
        updateBatchCategoryCutoffs,
        batchExcludedZones,
        updateBatchExcludedZones,
        batchDiscountType,
        batchDiscountValue,
        updateBatchDiscount,
        getAvailableBatchSlots,
        applyBatchDiscount,
        surgeConfig,
        updateSurgeConfig,
        legalContent,
        updateLegalContent,
        contactInfo,
        updateContactInfo,
        saveSystemSettings,
        saveDeliveryZones,
        calculateServiceFee,
        calculateDeliveryFee,
        currency,
        updateCurrency,

        // Platform & Rider Commissions
        platformCommissionRate,
        updatePlatformCommissionRate,
        riderCommissionType,
        riderCommissionValue,
        updateRiderCommissionSettings,

        // VAT settings
        vatEnabled,
        vatRate,
        updateVatSettings,

        // Max cart item limit
        maxCartItems,
        updateMaxCartItems,

        // Employee Management
        employees,
        myEmployeeProfile,
        addEmployee,
        createVendorDirectly,
        updateEmployee,
        removeEmployee,

        checkUser,
        finalizeLogin,
        login,
        register,
        logout,
        switchRole,
        overrideUserRole,
        updateProfile,
        resetUserPin,
        applyForVendor,
        applyForRider,
        addToCart,
        removeFromCart,
        updateCartQuantity,
        clearCart,
        updateCartItemAddons,
        placeOrder,
        updateVendorOrder,
        resubmitOrderReceipt,
        addProduct,
        updateProduct,
        deleteProduct,
        updateVendorProfile,
        acceptDelivery,
        updateDeliveryStatus,
        confirmDeliveryWithCode,
        getDeliveryCode,
        mergeOrdersIntoContext,
        fetchFullOrders,
        fetchMyOrders,
        fetchDeliveredOrders,
        fetchFullUsers,
        reopenCancelledOrder,
        updateOrderPayoutStatus,
        updateRiderProfile,
        toggleVendorStatus,
        toggleRiderStatus,
        deleteUser,
        suspendUser,
        reinstateUser,
        adminUpdateVendor,
        adminCreateOrder,
        adminCreateUser,
        adminUpdateUser,
        adminUpdateUserRole,

        // Kwara Coverage expansion fields
        coverageGuideText,
        updateCoverageGuideText,
        extremeLocationTiers,
        updateExtremeLocationTiers,
        extremeLocations,
        addExtremeLocation,
        removeExtremeLocation,
        updateExtremeLocations,
        savedAddresses,
        addSavedAddress,
        removeSavedAddress,
        reviews,
        addReview,

        // Notifications System
        notifications,
        addNotification,
        markNotificationAsRead,
        markAllNotificationsAsRead,
        clearAllNotifications,
        deleteNotification,

        // Wallet System Management
        walletTransactions,
        getUserWalletBalance,
        updateUserWalletBalance,
        walletFundingBankTransferEnabled,
        walletFundingMonnifyEnabled,
        walletFundingPaystackEnabled,
        updateWalletFundingModes,
        requestWalletFunding,
        approveWalletFunding,
        declineWalletFunding,

        // Receipt Pickup & Delivery System
        receiptPickupConfig,
        updateReceiptPickupConfig,
      }}
    >
      {children}
    </DatabaseContext.Provider>
  );
};

export const useDatabase = () => {
  const context = useContext(DatabaseContext);
  if (context === undefined) {
    throw new Error("useDatabase must be used within a DatabaseProvider");
  }
  return context;
};
