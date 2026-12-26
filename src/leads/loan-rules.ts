/**
 * Loan eligibility rules for the API.
 * The website repo has the same rules in az_web/app/lib/leads/loan-rules.ts.
 * The two repos deploy separately, so a change here must be copied there too.
 */

/** Min net monthly income for every loan / credit-card lead form. */
export const MIN_NET_MONTHLY_INCOME = 20000;
/** @deprecated Same floor as MIN_NET_MONTHLY_INCOME — kept for older imports. */
export const MIN_VEHICLE_NET_MONTHLY_INCOME = MIN_NET_MONTHLY_INCOME;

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

/** Personal loan / credit card: only 700. Vehicle uses 680. */
export const SELECTABLE_CIBIL_BANDS = ['above_700', 'below_700'] as const;
export const SELECTABLE_VEHICLE_CIBIL_BANDS = ['above_680', 'below_680'] as const;

export const MSG_NET_INCOME_MIN = 'Net monthly income must be at least ₹20,000';
export const MSG_VEHICLE_NET_INCOME_MIN = MSG_NET_INCOME_MIN;
export const MSG_CIBIL_BELOW =
  'Sorry, A CIBIL score below 700 does not match the current eligibility criteria.';
export const MSG_CIBIL_BELOW_680 =
  'Sorry, you are not eligible for this loan. A CIBIL score below 680 does not meet the current criteria.';
/** @deprecated Use MSG_CIBIL_BELOW_680. */
export const MSG_CIBIL_BELOW_650 = MSG_CIBIL_BELOW_680;
export const MSG_SALARY_CASH =
  'Sorry, you are not eligible for this loan. Salary credited in cash or by cheque does not meet the current criteria. Please apply if your salary is credited to a bank account.';
/** Partner / admin apply forms — short field error, not customer copy. */
export const MSG_SALARY_CASH_PANEL =
  'Cash or by cheque does not meet the current criteria.';

export function isVehicleLoanCategory(category?: string | null): boolean {
  const value = String(category ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  return value === 'vehicle_loan' || value === 'car_loan'; // car_loan = legacy alias only
}

export function isLoanAgainstCarCategory(category?: string | null): boolean {
  return (
    String(category ?? '')
      .trim()
      .toLowerCase()
      .replace(/-/g, '_') === 'loan_against_car'
  );
}

/** Vehicle purchase + loan against car share the 680 CIBIL bands. */
export function usesVehicleCibilBands(category?: string | null): boolean {
  const value = String(category ?? '')
    .trim()
    .toLowerCase()
    .replace(/-/g, '_');
  return isVehicleLoanCategory(value) || value === 'loan_against_car';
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
  return usesVehicleCibilBands(category) ? SELECTABLE_VEHICLE_CIBIL_BANDS : SELECTABLE_CIBIL_BANDS;
}

export function incomeFloor(_category?: string | null): number {
  return MIN_NET_MONTHLY_INCOME;
}

export function incomeMinMessage(_category?: string | null): string {
  return MSG_NET_INCOME_MIN;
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
  if (usesVehicleCibilBands(category)) {
    return band === 'below_680' || band === 'below_650' || band === 'below_600';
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
 * Loans: reject cash/cheque salary or low CIBIL.
 * Min net salary ₹20,000 (all loan types) is a field error via netMonthlyIncomeTooLow — not this popup.
 * FOIR / existing-EMI ratio checks are not used on lead forms.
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
  if (usesVehicleCibilBands(dto.category)) {
    if (cibilFailsEligibility(band, dto.category)) return MSG_CIBIL_BELOW_680;
    return null;
  }
  if (cibilFailsEligibility(band, dto.category)) return MSG_CIBIL_BELOW;
  return null;
}
