/** Personal-loan amount for commission: exact rupees, else midpoint of loan_amt range. */

export const PERSONAL_LOAN_AMOUNT_MIN = 5_00_000;
export const PERSONAL_LOAN_AMOUNT_MAX = 50_00_000;
export const HOME_LOAN_AMOUNT_MIN = 5_00_000;
export const HOME_LOAN_AMOUNT_MAX = 10_00_00_000;
export const VEHICLE_LOAN_AMOUNT_MIN = 1_00_000;
export const VEHICLE_LOAN_AMOUNT_MAX = 1_00_00_000;

export const CODE_LOAN_AMOUNT_REQUIRED = 'LOAN_AMOUNT_REQUIRED';

export const MSG_LOAN_AMOUNT_REQUIRED =
  'Set a loan amount before approving this personal loan. Commission cannot be ₹0.';

function roundMoney(n: number): number {
  return Math.round(Math.max(0, n) * 100) / 100;
}

/** Midpoint of `50000_100000`-style range keys. */
export function amountFromLoanAmtRange(loanAmt: unknown): number {
  const key = String(loanAmt ?? '').trim();
  if (!key) return 0;
  const m = key.match(/^(\d+)_(\d+)$/);
  if (!m) return 0;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= 0) return 0;
  return roundMoney((lo + hi) / 2);
}

export function leadLoanAmount(lead: {
  required_amount?: unknown;
  loan_amt?: unknown;
}): number {
  const exact = Number(lead.required_amount);
  if (Number.isFinite(exact) && exact > 0) return exact;
  return amountFromLoanAmtRange(lead.loan_amt);
}

/** Persist an exact amount when the client only sent a range. */
export function resolvePersonalLoanAmounts(input: {
  requiredAmount?: number | null;
  loanAmt?: string | null;
}): { requiredAmount: number | null; loanAmt: string | null } {
  const loanAmt = input.loanAmt != null && String(input.loanAmt).trim() !== ''
    ? String(input.loanAmt).trim()
    : null;
  const exact = Number(input.requiredAmount);
  if (Number.isFinite(exact) && exact > 0) {
    return { requiredAmount: Math.round(exact), loanAmt };
  }
  const fromRange = amountFromLoanAmtRange(loanAmt);
  if (fromRange > 0) {
    return { requiredAmount: fromRange, loanAmt };
  }
  return { requiredAmount: null, loanAmt };
}

/** Lead category stored with underscores, e.g. personal_loan, home_loan, vehicle_loan. */
export function isStoredLoanCategory(category: string | null | undefined): boolean {
  return /^[a-z][a-z0-9]*_loan$/.test(String(category ?? '').trim());
}

/** Fallback when a product row has no limit_start / limit_end yet. */
export function loanAmountBoundsForCategory(category?: string | null): { min: number; max: number } {
  const value = String(category ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  if (value.includes('vehicle') || value.includes('car')) {
    return { min: VEHICLE_LOAN_AMOUNT_MIN, max: VEHICLE_LOAN_AMOUNT_MAX };
  }
  if (value.includes('home') || value.includes('business') || value.includes('balance')) {
    return { min: HOME_LOAN_AMOUNT_MIN, max: HOME_LOAN_AMOUNT_MAX };
  }
  return { min: PERSONAL_LOAN_AMOUNT_MIN, max: PERSONAL_LOAN_AMOUNT_MAX };
}

/** Catalog limits win inside the product floor and ceiling. Missing rows use the product defaults. */
export function effectiveLoanAmountBounds(
  category: string | null | undefined,
  bounds?: { min: number; max: number } | null,
): { min: number; max: number } {
  const fallback = loanAmountBoundsForCategory(category);
  if (!bounds || !(bounds.max >= bounds.min)) return fallback;
  const min = Math.max(bounds.min, fallback.min);
  const max = Math.min(bounds.max, fallback.max);
  if (max < min) return fallback;
  return { min, max };
}

export function personalLoanAmountError(
  amount: unknown,
  bounds?: { min: number; max: number },
): string | null {
  const min = bounds?.min ?? PERSONAL_LOAN_AMOUNT_MIN;
  const max = bounds?.max ?? PERSONAL_LOAN_AMOUNT_MAX;
  const n = Number(amount);
  if (!Number.isFinite(n) || n < min || n > max) {
    return `Loan amount must be between ₹${min.toLocaleString('en-IN')} and ₹${max.toLocaleString('en-IN')}.`;
  }
  return null;
}
