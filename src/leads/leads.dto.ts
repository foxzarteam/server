import { Transform } from 'class-transformer';
import {
  Equals,
  IsBoolean,
  IsIn,
  IsNumber,
  MaxLength,
  IsOptional,
  IsString,
  Length,
  Matches,
  Min,
  MinLength,
  ValidateBy,
  ValidateIf,
  type ValidationArguments,
} from 'class-validator';
import { FALLBACK_INSURANCE_TYPES, INS_TYPE_SLUG_PATTERN } from '../catalog/catalog';
import { isMaskedPan, PAN_FORMAT_REGEX } from '../security/pan-crypto';
import {
  CIBIL_BANDS,
  LEAD_FULL_NAME_REGEX,
  STORED_EMPLOYMENT_TYPES,
} from './personal-loan-employment';
import { CREDIT_CARD_KINDS, FD_AMOUNT_MIN_ERROR, MIN_FD_CREDIT_AMOUNT } from './credit-card-profile';
import { incomeFloor, incomeMinMessage, isVehicleLoanCategory } from './loan-rules';
import { isStoredLoanCategory } from '../wallet/loan-amount';

function isCreditCardFd(o: { category?: string; creditCardKind?: string }): boolean {
  return o.category === 'credit_card' && String(o.creditCardKind ?? '').trim().toLowerCase() === 'fd';
}

function isBalanceTransferTopup(o: { category?: string }): boolean {
  return String(o.category ?? '').trim().toLowerCase() === 'balance_transfer_topup';
}

function isCreditCardNormal(o: { category?: string; creditCardKind?: string }): boolean {
  return o.category === 'credit_card' && String(o.creditCardKind ?? '').trim().toLowerCase() === 'normal';
}

function needsCibilBand(o: { category?: string; vehicleCategory?: string; creditCardKind?: string }): boolean {
  if (isCreditCardNormal(o)) return true;
  return (
    isStoredLoanCategory(o.category) &&
    String(o.vehicleCategory ?? '').trim().toLowerCase() !== 'used_car'
  );
}

function needsEmployment(o: { category?: string }): boolean {
  return isStoredLoanCategory(o.category) || isCreditCardNormal(o);
}

function needsExistingEmi(o: { category?: string }): boolean {
  return (
    (isStoredLoanCategory(o.category) && !isVehicleLoanCategory(o.category)) ||
    isCreditCardNormal(o)
  );
}

/** Matches active service slugs stored as lead category (e.g. personal-loan → personal_loan). */
export const LEAD_CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export { INS_TYPE_SLUG_PATTERN };

export const LOAN_AMT_VALUES = [
  '50000_100000',
  '25000_100000',
  '100000_200000',
  '200000_300000',
  '300000_400000',
  '400000_500000',
  '500000_600000',
  '600000_700000',
  '700000_800000',
  '800000_900000',
  '900000_1000000',
] as const;

/** Fallback list when `insurance_types` is unavailable. New types come from DB. */
export const INS_TYPE_VALUES = FALLBACK_INSURANCE_TYPES.map((t) => t.value);

const VEHICLE_CATEGORY_SLUG = /^[a-z][a-z0-9_]{0,63}$/;

function MinNetMonthlyIncome() {
  return ValidateBy({
    name: 'minNetMonthlyIncome',
    validator: {
      validate(value: unknown, args?: ValidationArguments) {
        const n = typeof value === 'number' ? value : Number(value);
        const category = (args?.object as { category?: string } | undefined)?.category;
        return Number.isFinite(n) && n >= incomeFloor(category);
      },
      defaultMessage(args?: ValidationArguments) {
        const category = (args?.object as { category?: string } | undefined)?.category;
        return incomeMinMessage(category);
      },
    },
  });
}

export const LEAD_STATUS_VALUES = [
  'pending',
  'kyc_progress',
  'in_process',
  'approved',
  'rejected',
] as const;

export class CreateLeadDto {
  /** Ignored on public create (referralCode only). Kept so old clients are not rejected. */
  @IsOptional()
  @IsString()
  userId?: string;

  @ValidateIf((o) => !isCreditCardFd(o) && !isBalanceTransferTopup(o))
  @IsString()
  @Length(10, 10, { message: 'PAN must be 10 characters' })
  @Matches(PAN_FORMAT_REGEX, { message: 'Invalid PAN format (e.g. ABCDE1234F)' })
  pan: string;

  @IsString()
  @Length(10, 10, { message: 'mobileNumber must be 10 digits' })
  @Matches(/^[6-9]\d{9}$/, { message: 'Invalid Indian mobile number' })
  mobileNumber: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 255, { message: 'Full name must be 2–255 characters' })
  @Matches(LEAD_FULL_NAME_REGEX, {
    message: 'Name should not contain special characters or numbers',
  })
  fullName: string;

  @ValidateIf((o) => isCreditCardNormal(o) || (o.email != null && o.email !== ''))
  @IsString({ message: 'Enter a valid email address' })
  @Matches(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, { message: 'Enter a valid email address' })
  @MaxLength(255, { message: 'Email must be 255 characters or less' })
  email?: string;

  /** Public PL/insurance apply forms always send this (Indian 6-digit PIN). */
  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.pincode != null && o.pincode !== '')
  @Length(6, 6, { message: 'Pincode must be 6 digits' })
  @Matches(/^[1-9][0-9]{5}$/, { message: 'Invalid Indian pincode (e.g. 302002)' })
  pincode?: string;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.requiredAmount != null)
  @Min(0, { message: 'Required amount must be positive' })
  requiredAmount?: number;

  @IsString()
  @Matches(LEAD_CATEGORY_PATTERN, {
    message: 'Invalid category (use service slug with underscores, e.g. personal_loan)',
  })
  category: string;

  @IsOptional()
  @IsString()
  @IsIn([...LOAN_AMT_VALUES], { message: 'Invalid loan amount range' })
  loanAmt?: string;

  @ValidateIf((o) => o.category === 'insurance')
  @IsString({ message: 'Insurance type is required' })
  @Matches(INS_TYPE_SLUG_PATTERN, { message: 'Invalid insurance type' })
  insType?: string;

  /** Required on personal, home, business, vehicle loans, and credit cards. */
  @ValidateIf((o) => needsEmployment(o))
  @IsIn([...STORED_EMPLOYMENT_TYPES], {
    message: 'Select salaried or self employee / business.',
  })
  employmentType?: string | null;

  @ValidateIf((o) => needsEmployment(o))
  @IsNumber({}, { message: 'Net monthly income is required' })
  @MinNetMonthlyIncome()
  netMonthlyIncome?: number;

  @ValidateIf((o) => isVehicleLoanCategory(o.category))
  @IsString({ message: 'Select vehicle category.' })
  @Matches(VEHICLE_CATEGORY_SLUG, { message: 'Select vehicle category.' })
  vehicleCategory?: string;

  @ValidateIf((o) => needsCibilBand(o))
  @IsIn([...CIBIL_BANDS], { message: 'Select your CIBIL score.' })
  cibilBand?: string;

  @ValidateIf((o) => o.category === 'credit_card')
  @IsIn([...CREDIT_CARD_KINDS], { message: 'Select FD Credit Card or Normal Credit Card.' })
  creditCardKind?: string;

  @ValidateIf((o) => isCreditCardFd(o))
  @IsNumber({}, { message: 'Enter FD amount.' })
  @Min(MIN_FD_CREDIT_AMOUNT, { message: FD_AMOUNT_MIN_ERROR })
  fdAmount?: number;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @IsString({ message: 'Enter car model.' })
  @Length(2, 120, { message: 'Enter car model (2–120 characters).' })
  carDetails?: string;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @IsString({ message: 'Enter vehicle RC number.' })
  @Matches(/^[A-Za-z]{2}[0-9]{1,2}[A-Za-z]{1,3}[0-9]{4}$/, {
    message: 'Enter a valid vehicle RC number (e.g. MH12AB1234).',
  })
  vehicleRc?: string;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean({ message: 'Select existing car loan yes or no.' })
  existingCarLoan?: boolean;

  @ValidateIf((o) => needsExistingEmi(o))
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean({ message: 'Tell us if a loan EMI is already running.' })
  hasExistingEmi?: boolean;

  @ValidateIf((o) => needsExistingEmi(o))
  @IsNumber({}, { message: 'Enter the total monthly EMI you pay.' })
  @Min(0, { message: 'Total monthly EMI cannot be negative.' })
  totalMonthlyEmi?: number;

  @IsOptional()
  @IsString()
  @Length(6, 12)
  @Matches(/^[A-Za-z0-9]+$/, { message: 'Invalid referral code' })
  referralCode?: string;

  @IsOptional()
  @IsString()
  @MinLength(20)
  idToken?: string;

  /** Set by Next BFF from the visitor IP. */
  @IsOptional()
  @IsString()
  @Length(3, 45)
  clientIp?: string;

  /**
   * Lead-form checkbox: T&C, Privacy Policy, and contact permission.
   * Required on public apply. Omitted for CRM/partner creates (stored as false).
   */
  @IsBoolean()
  @Equals(true, {
    message: 'Please agree to the T&C and Privacy Policy to continue.',
  })
  consentAccepted?: boolean;

  /** Balance-transfer answers. Stored in lead_details.form_data under these names. */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  loanType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  bank?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  balance?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  rate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  topup?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  emiDuration?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  emiTrack?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  employment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  income?: string;
}

export class UpdateLeadDto {
  @IsOptional()
  @IsString()
  fullName?: string;

  @IsOptional()
  @IsString()
  email?: string;

  @IsOptional()
  @IsString()
  @Length(10, 10, { message: 'mobileNumber must be 10 digits' })
  @Matches(/^[6-9]\d{9}$/, { message: 'Invalid Indian mobile number' })
  mobileNumber?: string;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.pan != null && o.pan !== '' && !isMaskedPan(String(o.pan)))
  @Length(10, 10, { message: 'PAN must be 10 characters' })
  @Matches(PAN_FORMAT_REGEX, { message: 'Invalid PAN format (e.g. ABCDE1234F)' })
  pan?: string;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.pincode != null && o.pincode !== '')
  @Length(6, 6, { message: 'Pincode must be 6 digits' })
  @Matches(/^[1-9][0-9]{5}$/, { message: 'Invalid Indian pincode' })
  pincode?: string;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.requiredAmount != null)
  @Min(0, { message: 'Required amount must be positive' })
  requiredAmount?: number | null;

  @IsOptional()
  @IsString()
  @Matches(LEAD_CATEGORY_PATTERN, { message: 'Invalid category' })
  category?: string;

  @IsOptional()
  @IsString()
  @IsIn([...LEAD_STATUS_VALUES], {
    message: `Status must be one of: ${LEAD_STATUS_VALUES.join(', ')}`,
  })
  status?: string;

  /** Personal loan: percentage 0.1–10. Insurance: fixed rupees 100–30000. */
  @IsOptional()
  @IsIn(['percentage', 'fixed'])
  commissionType?: 'percentage' | 'fixed' | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  commissionValue?: number | null;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.clientIp != null && o.clientIp !== '')
  @Length(1, 45)
  clientIp?: string | null;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  loanType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  bank?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  balance?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  rate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  topup?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  emiDuration?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  emiTrack?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  employment?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  income?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  leadQuality?: string;

  @IsOptional()
  @IsString()
  @IsIn([...LOAN_AMT_VALUES], { message: 'Invalid loan amount range' })
  loanAmt?: string | null;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.insType != null && o.insType !== '')
  @Matches(INS_TYPE_SLUG_PATTERN, { message: 'Invalid insurance type' })
  insType?: string | null;

  @IsOptional()
  @ValidateIf((o) => o.employmentType != null && o.employmentType !== '')
  @IsIn([...STORED_EMPLOYMENT_TYPES], {
    message: 'Select salaried or self employee / business.',
  })
  employmentType?: string | null;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.netMonthlyIncome != null)
  @MinNetMonthlyIncome()
  netMonthlyIncome?: number | null;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.vehicleCategory != null && o.vehicleCategory !== '')
  @Matches(VEHICLE_CATEGORY_SLUG, { message: 'Select vehicle category.' })
  vehicleCategory?: string | null;

  @IsOptional()
  @ValidateIf((o) => o.cibilBand != null && o.cibilBand !== '')
  @IsIn([...CIBIL_BANDS], { message: 'Select your CIBIL score.' })
  cibilBand?: string | null;

  @IsOptional()
  @ValidateIf((o) => o.creditCardKind != null && o.creditCardKind !== '')
  @IsIn([...CREDIT_CARD_KINDS], { message: 'Select FD Credit Card or Normal Credit Card.' })
  creditCardKind?: string | null;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.fdAmount != null)
  @Min(MIN_FD_CREDIT_AMOUNT, { message: FD_AMOUNT_MIN_ERROR })
  fdAmount?: number | null;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.carDetails != null && o.carDetails !== '')
  @Length(2, 120)
  carDetails?: string | null;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.vehicleRc != null && o.vehicleRc !== '')
  @Matches(/^[A-Za-z]{2}[0-9]{1,2}[A-Za-z]{1,3}[0-9]{4}$/, {
    message: 'Enter a valid vehicle RC number (e.g. MH12AB1234).',
  })
  vehicleRc?: string | null;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean()
  existingCarLoan?: boolean | null;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean()
  hasExistingEmi?: boolean | null;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.totalMonthlyEmi != null)
  @Min(0)
  totalMonthlyEmi?: number | null;

  @IsOptional()
  @IsString()
  agentId?: string;

  /** Internal: set after customer OTP (chat complete) or CRM. Not shown on public forms. */
  @IsOptional()
  @IsBoolean()
  otpVerified?: boolean;

  /** Set when a public apply upgrades an OTP draft after the consent checkbox. */
  @IsOptional()
  @IsBoolean()
  consentAccepted?: boolean;

  /** Panel multi-step edit extras → lead_details.form_data */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  dob?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  homeAddress?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  state?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  houseType?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  companyName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  companyAddress?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  workCity?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  workPincode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  workState?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  businessRegistration?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  yearlyTurnover?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  businessVintage?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  businessType?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  businessPlace?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  loanPurpose?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  transferMode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  carOwnership?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  carYear?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  pendingCarLoan?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  propertyPincode?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  otherBank?: string | null;
}

/** Admin CRM — create lead with optional status/notes. */
export class AdminCreateLeadDto {
  @IsString()
  @Length(10, 10, { message: 'PAN must be 10 characters' })
  @Matches(PAN_FORMAT_REGEX, { message: 'Invalid PAN format (e.g. ABCDE1234F)' })
  pan: string;

  @IsString()
  @Length(10, 10, { message: 'mobileNumber must be 10 digits' })
  @Matches(/^[6-9]\d{9}$/, { message: 'Invalid Indian mobile number' })
  mobileNumber: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(2, 255, { message: 'Full name must be 2–255 characters' })
  @Matches(LEAD_FULL_NAME_REGEX, {
    message: 'Name should not contain special characters or numbers',
  })
  fullName: string;

  @IsOptional()
  @IsString()
  email?: string;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.pincode != null && o.pincode !== '')
  @Length(6, 6, { message: 'Pincode must be 6 digits' })
  @Matches(/^[1-9][0-9]{5}$/, { message: 'Invalid Indian pincode' })
  pincode?: string;

  @IsOptional()
  @IsNumber()
  @ValidateIf((o) => o.requiredAmount != null)
  @Min(0, { message: 'Required amount must be positive' })
  requiredAmount?: number;

  @IsString()
  @Matches(LEAD_CATEGORY_PATTERN, {
    message: 'Invalid category (use service slug with underscores, e.g. personal_loan)',
  })
  category: string;

  @IsOptional()
  @IsString()
  @IsIn([...LEAD_STATUS_VALUES], {
    message: `Status must be one of: ${LEAD_STATUS_VALUES.join(', ')}`,
  })
  status?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  @IsIn([...LOAN_AMT_VALUES], { message: 'Invalid loan amount range' })
  loanAmt?: string;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.insType != null && o.insType !== '')
  @Matches(INS_TYPE_SLUG_PATTERN, { message: 'Invalid insurance type' })
  insType?: string;

  @ValidateIf((o) => isStoredLoanCategory(o.category))
  @IsIn([...STORED_EMPLOYMENT_TYPES], {
    message: 'Select salaried or self employee / business.',
  })
  employmentType?: string | null;

  @ValidateIf((o) => isStoredLoanCategory(o.category))
  @IsNumber({}, { message: 'Net monthly income is required' })
  @MinNetMonthlyIncome()
  netMonthlyIncome?: number;

  @ValidateIf((o) => isVehicleLoanCategory(o.category))
  @IsString({ message: 'Select vehicle category.' })
  @Matches(VEHICLE_CATEGORY_SLUG, { message: 'Select vehicle category.' })
  vehicleCategory?: string;

  @ValidateIf((o) => needsCibilBand(o))
  @IsIn([...CIBIL_BANDS], { message: 'Select your CIBIL score.' })
  cibilBand?: string;

  @ValidateIf((o) => o.creditCardKind != null && o.creditCardKind !== '')
  @IsIn([...CREDIT_CARD_KINDS], { message: 'Select FD Credit Card or Normal Credit Card.' })
  creditCardKind?: string;

  @ValidateIf((o) => isCreditCardFd(o))
  @IsNumber({}, { message: 'Enter FD amount.' })
  @Min(MIN_FD_CREDIT_AMOUNT, { message: FD_AMOUNT_MIN_ERROR })
  fdAmount?: number;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @IsString({ message: 'Enter car model.' })
  @Length(2, 120, { message: 'Enter car model (2–120 characters).' })
  carDetails?: string;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @IsString({ message: 'Enter vehicle RC number.' })
  @Matches(/^[A-Za-z]{2}[0-9]{1,2}[A-Za-z]{1,3}[0-9]{4}$/, {
    message: 'Enter a valid vehicle RC number (e.g. MH12AB1234).',
  })
  vehicleRc?: string;

  @ValidateIf(
    (o) =>
      isVehicleLoanCategory(o.category) &&
      String(o.vehicleCategory ?? '').trim().toLowerCase() === 'used_car',
  )
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean({ message: 'Select existing car loan yes or no.' })
  existingCarLoan?: boolean;

  @ValidateIf((o) => isStoredLoanCategory(o.category) && !isVehicleLoanCategory(o.category))
  @Transform(({ value }) => {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return value;
  })
  @IsBoolean({ message: 'Tell us if a loan EMI is already running.' })
  hasExistingEmi?: boolean;

  @ValidateIf((o) => isStoredLoanCategory(o.category) && !isVehicleLoanCategory(o.category))
  @IsNumber({}, { message: 'Enter the total monthly EMI you pay.' })
  @Min(0, { message: 'Total monthly EMI cannot be negative.' })
  totalMonthlyEmi?: number;

  /** Ignored on admin/partner create. Those leads are stored with consent yes. */
  @IsOptional()
  @IsBoolean()
  consentAccepted?: boolean;

  /** Ignored. Admin and partner add-lead does not use a phone OTP. */
  @IsOptional()
  @IsString()
  idToken?: string;

  /** Browser IP from the Next BFF. Prefer `x-az-client-ip` when both are present. */
  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.clientIp != null && o.clientIp !== '')
  @Length(1, 45)
  clientIp?: string | null;
}

export class RevealPanDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
