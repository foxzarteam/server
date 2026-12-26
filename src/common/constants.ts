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

export function getCurrentIsoTime(): string {
  return new Date().toISOString();
}
