/** Columns copied into public.lead_details.form_data. Not identity or CRM fields. */
export const LEAD_FORM_KEYS = [
  'required_amount',
  'loan_amt',
  'employment_type',
  'net_monthly_income',
  'cibil_band',
  'has_existing_emi',
  'total_monthly_emi',
  'vehicle_category',
  'car_details',
  'vehicle_rc',
  'existing_car_loan',
  'ins_type',
  'credit_card_kind',
  'fd_amount',
  'notes',
  'loanType',
  'bank',
  'balance',
  'rate',
  'topup',
  'emiDuration',
  'emiTrack',
  'employment',
  'income',
  'leadQuality',
  'apply_source',
  'apply_ref',
  'dob',
  'home_address',
  'city',
  'state',
  'house_type',
  'company_name',
  'company_address',
  'work_city',
  'work_pincode',
  'work_state',
  'business_registration',
  'yearly_turnover',
  'business_vintage',
  'business_type',
  'business_place',
  'loan_purpose',
  'transfer_mode',
  'car_ownership',
  'car_year',
  'pending_car_loan',
  'property_pincode',
  'other_bank',
] as const;

const FORM_KEY_SET = new Set<string>(LEAD_FORM_KEYS);

export function isLeadFormColumn(column: string | null | undefined): boolean {
  return Boolean(column && FORM_KEY_SET.has(column));
}

/** Keys that this write actually set. Partial updates must not wipe other form fields. */
export function pickLeadFormFields(payload: Record<string, unknown>): Record<string, unknown> {
  const form: Record<string, unknown> = {};
  for (const key of LEAD_FORM_KEYS) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) form[key] = payload[key];
  }
  return form;
}

export function stripLeadFormFields(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  for (const key of LEAD_FORM_KEYS) delete next[key];
  return next;
}

export function overlayLeadForm(
  row: Record<string, unknown>,
  formData: unknown,
): Record<string, unknown> {
  if (!formData || typeof formData !== 'object' || Array.isArray(formData)) return row;
  const next = { ...row };
  for (const [key, value] of Object.entries(formData as Record<string, unknown>)) {
    // A copied JSON null must not hide a value still stored on the lead row.
    if (value == null && next[key] != null) continue;
    next[key] = value;
  }
  return next;
}
