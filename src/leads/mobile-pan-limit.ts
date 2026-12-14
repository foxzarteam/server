/**
 * Mobile is the primary customer identifier.
 * Apply rule: one open/rejected application per product per mobile (PAN is not the key).
 *
 * Pure helpers live here so controllers stay thin and tests do not need a live DB.
 */

import { isApprovedLeadStatus } from '../common/lead-status';

export { isApprovedLeadStatus };

/** Legacy code kept for public error mapping of older API responses. */
export const CODE_MOBILE_PAN_LIMIT_REACHED = 'MOBILE_PAN_LIMIT_REACHED';

/** Same mobile already has this product in progress or rejected. */
export const CODE_PHONE_PRODUCT_BLOCKED = 'PHONE_PRODUCT_BLOCKED';

/** Legacy applicant-facing text (old 4-PAN rule). Kept for public error mapping. */
export const MSG_MOBILE_PAN_LIMIT_REACHED =
  'This mobile number has already been used for multiple applications. Please use a different mobile number.';

export const MSG_PHONE_PRODUCT_BLOCKED =
  'You already have an application for this product with this mobile number.';

export class LeadRuleError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'LeadRuleError';
    this.code = code;
  }
}

/** Which form field should show this rule error. Eligibility stays a popup. */
export function leadRuleField(err: LeadRuleError): string | undefined {
  if (err.code === 'LOAN_NOT_ELIGIBLE') return undefined;
  if (err.code === CODE_MOBILE_PAN_LIMIT_REACHED || err.code === CODE_PHONE_PRODUCT_BLOCKED) {
    return 'mobileNumber';
  }
  const message = err.message.toLowerCase();
  if (message.includes('vehicle category')) return 'vehicleCategory';
  if (message.includes('income')) return 'netMonthlyIncome';
  if (message.includes('cibil')) return 'cibilBand';
  if (message.includes('employment') || message.includes('salaried')) return 'employmentType';
  if (message.includes('already running')) return 'hasExistingEmi';
  if (message.includes('emi')) return 'totalMonthlyEmi';
  if (message.includes('pincode')) return 'pincode';
  if (message.includes('loan amount') || message.includes('required amount')) return 'requiredAmount';
  if (message.includes('name')) return 'fullName';
  return 'pan';
}

export type ExistingLeadSnapshot = {
  id?: string;
  mobile: string;
  panHash: string | null;
  category: string;
  insType?: string | null;
  status: string;
  isDraft: boolean;
};

export type DuplicateGateResult =
  | { allowed: true }
  | {
      allowed: false;
      gate: 2;
      code: typeof CODE_PHONE_PRODUCT_BLOCKED;
      message: string;
      status: string;
      category: string;
      insType: string | null;
    };

export function normalizeLeadCategory(category?: string | null): string {
  const c = String(category ?? '').trim();
  return c || 'personal_loan';
}

export function normalizeLeadInsType(
  category: string,
  insType?: string | null,
): string | null {
  if (normalizeLeadCategory(category) !== 'insurance') return null;
  const t = String(insType ?? '')
    .trim()
    .toLowerCase();
  return t || null;
}

function canonicalCategory(category?: string | null): string {
  const c = String(category ?? '').trim();
  if (c === 'car_loan' || c === 'car-loan') return 'vehicle_loan';
  return c || 'personal_loan';
}

function canonicalInsType(insType?: string | null): string {
  const t = String(insType ?? '').trim().toLowerCase();
  if (t === 'car_insurance') return 'vehicle_insurance';
  if (t === 'third_party_pvt_car_insurance') return 'third_party_pvt_vehicle_insurance';
  return t;
}

export function isSameProduct(
  a: { category?: string | null; insType?: string | null },
  b: { category?: string | null; insType?: string | null },
): boolean {
  const catA = canonicalCategory(a.category);
  const catB = canonicalCategory(b.category);
  if (!catA || !catB || catA !== catB) return false;
  if (catA !== 'insurance') return true;
  return canonicalInsType(a.insType) === canonicalInsType(b.insType);
}

/**
 * Newest real lead for this mobile + product.
 * Approved → allow another apply. Rejected or in progress → block.
 * PAN is not used.
 */
export function findBlockingPhoneProductLead(
  input: {
    mobile: string;
    category?: string | null;
    insType?: string | null;
    ignoreLeadId?: string;
  },
  leads: ExistingLeadSnapshot[],
): ExistingLeadSnapshot | null {
  const mobile = input.mobile.trim();
  if (!mobile) return null;
  const ignore = String(input.ignoreLeadId ?? '').trim();

  for (const lead of leads) {
    if (lead.mobile.trim() !== mobile) continue;
    if (ignore && String(lead.id ?? '').trim() === ignore) continue;
    if (!isSameProduct(input, lead)) continue;
    if (lead.isDraft) continue;
    if (isApprovedLeadStatus(lead.status)) return null;
    return lead;
  }
  return null;
}

export function evaluateDuplicateGates(input: {
  mobile: string;
  category?: string | null;
  insType?: string | null;
  existingLeads: ExistingLeadSnapshot[];
  ignoreLeadId?: string;
}): DuplicateGateResult {
  const blocking = findBlockingPhoneProductLead(
    {
      mobile: input.mobile,
      category: input.category,
      insType: input.insType,
      ignoreLeadId: input.ignoreLeadId,
    },
    input.existingLeads,
  );
  if (!blocking) return { allowed: true };

  const status = String(blocking.status ?? 'pending').trim().toLowerCase() || 'pending';
  const product = normalizeLeadCategory(blocking.category);
  const label = product === 'insurance'
    ? normalizeLeadInsType(product, blocking.insType) || 'insurance'
    : product.replace(/_/g, ' ');
  const shown =
    status === 'kyc_progress'
      ? 'KYC progress'
      : status === 'in_process'
        ? 'Under Review'
        : status === 'pending'
          ? 'KYC pending'
          : status;
  const message =
    status === 'rejected'
      ? `Your ${label} application was not approved. You cannot apply again for this product with this mobile number.`
      : `Your ${label} application status is ${shown}.`;

  return {
    allowed: false,
    gate: 2,
    code: CODE_PHONE_PRODUCT_BLOCKED,
    message,
    status,
    category: product,
    insType: normalizeLeadInsType(blocking.category, blocking.insType),
  };
}

export function isMobilePanLimitText(raw: string | undefined | null): boolean {
  const m = String(raw ?? '');
  return (
    m.includes(CODE_MOBILE_PAN_LIMIT_REACHED) ||
    /already been used for multiple applications/i.test(m)
  );
}
