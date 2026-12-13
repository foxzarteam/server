/**
 * Loan eligibility rules for the API.
 * The website repo has the same rules in az_web/app/lib/leads/loan-rules.ts.
 * The two repos deploy separately, so a change here must be copied there too.
 */

export const MIN_NET_MONTHLY_INCOME = 18000;
export const MIN_VEHICLE_NET_MONTHLY_INCOME = 10000;

export const CIBIL_BANDS = [
  'above_700',
  'below_700',
  'above_680',
  'below_680',
  'unknown',
  'above_650',
  'below_650',
  'above_600',
  'below_600',
] as const;
export type CibilBand = (typeof CIBIL_BANDS)[number];

/** Personal loan / credit card: only 700. Vehicle keeps the 650 set. */
export const SELECTABLE_CIBIL_BANDS = ['above_700', 'below_700'] as const;
export const SELECTABLE_VEHICLE_CIBIL_BANDS = ['above_650', 'below_650', 'unknown'] as const;

export const MSG_NET_INCOME_MIN = 'Net monthly income must be at least ₹18,000';
export const MSG_VEHICLE_NET_INCOME_MIN = 'Net monthly income must be at least ₹10,000';
export const MSG_CIBIL_BELOW =
  'Sorry, A CIBIL score below 700 does not match the current eligibility criteria.';
export const MSG_CIBIL_BELOW_650 =
  'Sorry, you are not eligible for this loan. A CIBIL score below 650 does not meet the current criteria.';
export const MSG_EMI_HALF =
  'Sorry, you are not eligible for this loan. Your existing EMI is half or more of your net monthly income.';
export const MSG_FOIR =
  'Sorry, you are not eligible for this loan. The EMI for this loan amount, with your existing EMI, is more than the allowed share of your net monthly income.';

/** Same reducing-balance inputs as the public EMI calculator defaults. */
export const FOIR_ANNUAL_RATE = 12;
export const FOIR_YEARS = 4;
export const FOIR_SALARIED = 0.5;
export const FOIR_SELF_EMPLOYED = 0.45;

/** Monthly EMI for the loan amount the customer asked for. */
export function monthlyReducingEmi(principal: number): number {
  if (!(principal > 0)) return 0;
  const monthlyRate = FOIR_ANNUAL_RATE / 100 / 12;
  const months = FOIR_YEARS * 12;
  const growth = Math.pow(1 + monthlyRate, months);
  return Math.round((principal * monthlyRate * growth) / (growth - 1));
}
export const MSG_SALARY_CASH =
  'Sorry, you are not eligible for this loan. Salary credited in cash or by cheque does not meet the current criteria. Please apply if your salary is credited to a bank account.';

export function isVehicleLoanCategory(category?: string | null): boolean {
  const value = String(category ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  return value === 'vehicle_loan' || value === 'car_loan';
}

export function isCreditCardCategory(category?: string | null): boolean {
  return (
    String(category ?? '')
      .trim()
      .toLowerCase()
      .replace(/-/g, '_') === 'credit_card'
  );
}

export function selectableCibilBands(category?: string | null): readonly CibilBand[] {
  return isVehicleLoanCategory(category) ? SELECTABLE_VEHICLE_CIBIL_BANDS : SELECTABLE_CIBIL_BANDS;
}

export function incomeFloor(category?: string | null): number {
  return isVehicleLoanCategory(category) || isCreditCardCategory(category)
    ? MIN_VEHICLE_NET_MONTHLY_INCOME
    : MIN_NET_MONTHLY_INCOME;
}

export function incomeMinMessage(category?: string | null): string {
  return isVehicleLoanCategory(category) || isCreditCardCategory(category)
    ? MSG_VEHICLE_NET_INCOME_MIN
    : MSG_NET_INCOME_MIN;
}

export function storedCibilBand(raw?: string | null): CibilBand | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (
    v === 'above_700' ||
    v === 'below_700' ||
    v === 'above_680' ||
    v === 'below_680' ||
    v === 'unknown' ||
    v === 'above_650' ||
    v === 'below_650' ||
    v === 'above_600' ||
    v === 'below_600'
  ) {
    return v;
  }
  return null;
}

function cibilFailsEligibility(band: CibilBand | null, category?: string | null): boolean {
  if (!band) return false;
  if (isVehicleLoanCategory(category)) {
    return band === 'below_650' || band === 'below_600';
  }
  return (
    band === 'below_700' ||
    band === 'below_680' ||
    band === 'below_650' ||
    band === 'below_600' ||
    band === 'unknown'
  );
}

export function netMonthlyIncomeTooLow(income: number | null | undefined, category?: string | null): boolean {
  return income == null || !Number.isFinite(Number(income)) || Number(income) < incomeFloor(category);
}

/**
 * Loans: reject cash/cheque salary, low CIBIL, or a FOIR breach.
 * FOIR is (existing EMI + EMI of the requested loan amount) / net income.
 * Salaried cap is 50%. Self-employed cap is 45%. The loan EMI uses 12% for 4 years.
 * With no loan amount, only an existing EMI of half the income or more is rejected.
 * Vehicle loan: reject cash/cheque salary, or CIBIL below 650. No EMI rule.
 * A missing or non-positive income is a field error, not this popup.
 */
export function loanNotEligibleMessage(dto: {
  category?: string | null;
  netMonthlyIncome?: number | null;
  employmentType?: string | null;
  cibilBand?: string | null;
  hasExistingEmi?: boolean | null;
  totalMonthlyEmi?: number | null;
  requiredAmount?: number | null;
}): string | null {
  const employment = String(dto.employmentType ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s/-]+/g, '_');
  if (employment === 'salaried_cash') return MSG_SALARY_CASH;
  const income = Number(dto.netMonthlyIncome);
  if (!Number.isFinite(income) || income <= 0) return null;
  const band = storedCibilBand(dto.cibilBand);
  if (isVehicleLoanCategory(dto.category)) {
    if (cibilFailsEligibility(band, dto.category)) return MSG_CIBIL_BELOW_650;
    return null;
  }
  if (cibilFailsEligibility(band, dto.category)) return MSG_CIBIL_BELOW;
  const existing =
    dto.hasExistingEmi === true && Number.isFinite(Number(dto.totalMonthlyEmi))
      ? Math.max(0, Math.round(Number(dto.totalMonthlyEmi)))
      : 0;
  const principal = Number(dto.requiredAmount);
  const proposed = Number.isFinite(principal) && principal > 0 ? monthlyReducingEmi(principal) : 0;
  if (proposed > 0) {
    const cap = employment === 'self_employed' ? FOIR_SELF_EMPLOYED : FOIR_SALARIED;
    if ((existing + proposed) * 100 >= income * cap * 100) return MSG_FOIR;
    return null;
  }
  if (existing > 0 && existing * 2 >= income) return MSG_EMI_HALF;
  return null;
}
