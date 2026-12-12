export const TABLE_OTP_SESSIONS = 'otp_sessions';
export const TABLE_USERS = 'users';
export const TABLE_PARTNER_KYC = 'partner_kyc';
export const TABLE_LEADS = 'leads';
/** Form answers copied off leads. One row per lead id. */
export const TABLE_LEAD_DETAILS = 'lead_details';
/** Loan/insurance page catalog (slugs, limits). Not `product` (All Products cards). */
export const TABLE_CATEGORY = 'category';
/** All Products catalog cards. Not `category` (loan/insurance pages) and not partner KYC. */
export const TABLE_PRODUCT = 'product';
/** Insurance subtypes (life / health / motor / cyber / future rows). */
export const TABLE_INSURANCE_TYPES = 'insurance_types';
/** Vehicle loan subtypes (new car, taxi, tractor, and later rows). */
export const TABLE_VEHICLE_CATEGORIES = 'vehicle_categories';
export const TABLE_PAYMENT_ACCOUNTS = 'payment_accounts';
export const TABLE_WALLET = 'wallet';
/** Admin/staff panel users (`public.auth`). */
export const TABLE_AUTH = 'auth';
export const TABLE_CONTACT = 'contact';
/** Encrypted integration secrets (WhatsApp Cloud API). One row per key. */
export const TABLE_APP_SETTINGS = 'app_settings';
/** One WhatsApp conversation per phone. */
export const TABLE_WP_ENQUIRIES = 'wp_enquiries';
/** PAN reveal / partner-send audit trail. */
export const TABLE_PAN_ACCESS_AUDIT = 'pan_access_audit';
/** Max 4 unique PAN fingerprints per mobile. */
export const TABLE_LEAD_MOBILE_PAN_SLOTS = 'lead_mobile_pan_slots';

/** Max OTP sends per mobile per calendar day (IST). */
export const OTP_MAX_SENDS_PER_DAY = 5;

export const MSG_OTP_SESSION_FAILED = 'Failed to create OTP session.';
export const MSG_OTP_SENT = 'OTP sent successfully.';
export const MSG_OTP_VERIFY_FAILED = 'Verification failed.';
export const MSG_OTP_VERIFIED = 'OTP verified successfully.';
export const MSG_OTP_FIREBASE_NOT_CONFIGURED =
  'Firebase verification is not configured on the server.';
export const MSG_OTP_FIREBASE_MISMATCH = 'Mobile number does not match Firebase token.';
export const MSG_OTP_DAILY_LIMIT =
  `Daily OTP limit reached for this mobile number (max ${OTP_MAX_SENDS_PER_DAY} OTPs per day). Please try again tomorrow.`;
export const PHONE_VERIFICATION_WINDOW_MINUTES = 30;

export function getCurrentIsoTime(): string {
  return new Date().toISOString();
}

/** Start of today in IST (Asia/Kolkata), as UTC ISO string. */
export function startOfTodayIstIso(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return new Date(`${y}-${m}-${d}T00:00:00+05:30`).toISOString();
}
