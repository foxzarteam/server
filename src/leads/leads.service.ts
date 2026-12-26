import { ForbiddenException, Inject, Injectable, Logger } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_CLIENT } from '../config/supabase';
import {
  TABLE_LEAD_DETAILS,
  TABLE_LEADS,
} from '../common/constants';
import { resolveIpLocation, resolveIpLocationsBatch } from '../common/ip-geo';
import { OtpService } from '../otp/otp.service';
import {
  hashPan,
  isMaskedPan,
  isValidPanFormat,
  normalizePan,
  panStorageFields,
  redactSensitiveLeadPayload,
  toSafeLeadRow,
  decryptPan,
  maskPan,
} from '../security/pan-crypto';
import { UsersService } from '../users/users.service';
import { WalletService } from '../wallet/wallet.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { ServicesService } from '../services/services.service';
import {
  CODE_LOAN_AMOUNT_REQUIRED,
  leadLoanAmount,
  MSG_LOAN_AMOUNT_REQUIRED,
  isStoredLoanCategory,
  effectiveLoanAmountBounds,
  personalLoanAmountError,
  resolvePersonalLoanAmounts,
} from '../wallet/loan-amount';
import { commissionInputError } from '../wallet/lead-commission';
import {
  CODE_APPROVE_ADMIN_ONLY,
  isCommissionAffectingChange,
  MSG_APPROVE_ADMIN_ONLY,
  MSG_WALLET_SYNC_FAILED,
  MSG_WALLET_SYNC_FAILED_STATUS_SAVED,
  requiresAdminCommissionGate,
  WalletSyncError,
} from '../wallet/wallet-sync';
import {
  AdminCreateLeadDto,
  CreateLeadDto,
  UpdateLeadDto,
} from './leads.dto';
import { leadWriteErrorCode, mapLeadWriteError } from './lead-write-errors';
import {
  CODE_PHONE_PRODUCT_BLOCKED,
  LeadRuleError,
  MSG_PHONE_PRODUCT_BLOCKED,
  leadRuleField,
} from './mobile-pan-limit';
import {
  kycEmploymentBucket,
  leadFullNameError,
  loanNotEligibleMessage,
  loanProfileError,
  personalLoanEmploymentError,
  storedCibilBand,
  storedEmploymentType,
} from './personal-loan-employment';
import {
  creditCardLeadColumns,
  creditCardProfileError,
  creditCardWorkColumns,
  fdCreditPlaceholderPan,
  storedCreditCardKind,
} from './credit-card-profile';
import { isVehicleLoanCategory } from './loan-rules';
import { prepareBalanceTransferLead } from './balance-transfer-apply';
import {
  isLeadFormColumn,
  overlayLeadForm,
  pickLeadFormFields,
  stripLeadFormFields,
} from './lead-form-store';
import {
  mergePanelApplyFileData,
  panelApplyFormExtras,
  parsePanelApplyPasswords,
  parseOtherDocFilePasswords,
  parseRemovedPanelApplyDocuments,
  removedPanelApplyStorageKeys,
  presentPanelApplyDocuments,
  resolvePanelApplyFileEntry,
  uploadPanelApplyFiles,
  type PanelApplyActor,
  type PanelApplyDocumentMeta,
  type PanelApplyUpload,
} from './lead-panel-apply';
import { r2DeleteObject, r2DeletePrefix, r2GetObject } from '../storage/r2';
import { LEAD_DRAFT_PAN } from './lead-draft';
import {
  blockingApplicationMessage,
  categoryLabel,
  categoryLookupKeys,
  insTypeLookupKeys,
  isDraftLead,
  normalizeStoredCategory,
  normalizeStoredInsType,
  productLabel,
  statusLabel,
} from './lead-present';
import { isApprovedLeadStatus } from '../common/lead-status';

export type LeadMutationActor = {
  sub?: string;
  email?: string;
  role?: string;
};

@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);
  private geoFillRunning = false;

  constructor(
    @Inject(SUPABASE_CLIENT) private readonly supabase: SupabaseClient,
    private readonly otpService: OtpService,
    private readonly usersService: UsersService,
    private readonly walletService: WalletService,
    private readonly servicesService: ServicesService,
    private readonly whatsapp: WhatsappService,
  ) {}

  private get leads() {
    return this.supabase.from(TABLE_LEADS);
  }

  private safeLead(row: Record<string, unknown> | null): Record<string, unknown> | null {
    if (!row) return null;
    return toSafeLeadRow(row);
  }

  /** Run short .in() chunks together. One giant id list overflows the request URL. */
  private async mapInChunks<T>(
    items: T[],
    size: number,
    concurrency: number,
    run: (chunk: T[]) => Promise<void>,
  ): Promise<void> {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    const width = Math.max(1, concurrency);
    for (let i = 0; i < chunks.length; i += width) {
      await Promise.all(chunks.slice(i, i + width).map((chunk) => run(chunk)));
    }
  }

  private async overlayFormRows(rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    const ids = [...new Set(rows.map((row) => String(row.id ?? '').trim()).filter(Boolean))];
    if (!ids.length) return rows;
    const byId = new Map<string, { form_data?: unknown; file_data?: unknown }>();
    await this.mapInChunks(ids, 100, 6, async (chunk) => {
      const { data, error } = await this.supabase
        .from(TABLE_LEAD_DETAILS)
        .select('lead_id, form_data, file_data')
        .in('lead_id', chunk);
      if (error || !data) {
        if (error) console.error('LeadsService.overlayFormRows', error.message);
        return;
      }
      for (const row of data) {
        byId.set(String((row as { lead_id?: string }).lead_id ?? ''), {
          form_data: (row as { form_data?: unknown }).form_data,
          file_data: (row as { file_data?: unknown }).file_data,
        });
      }
    });
    return rows.map((row) => {
      const detail = byId.get(String(row.id ?? '').trim());
      const merged = overlayLeadForm(row, detail?.form_data);
      const documents = presentPanelApplyDocuments(detail?.file_data);
      if (documents.length) merged.documents = documents;
      return merged;
    });
  }

  private async overlayForm(row: Record<string, unknown> | null): Promise<Record<string, unknown> | null> {
    if (!row) return null;
    const [one] = await this.overlayFormRows([row]);
    return one ?? row;
  }

  private storedInsMatches(category: string, raw: unknown, keys: string[]): boolean {
    const stored = normalizeStoredInsType(category, String(raw ?? ''));
    return stored != null && keys.includes(stored);
  }

  private async pickCategoryRow(
    rows: Record<string, unknown>[],
    category: string,
    insType: string | null,
  ): Promise<Record<string, unknown> | null> {
    const overlaid = await this.overlayFormRows(rows);
    if (category !== 'insurance' || !insType) return overlaid[0] ?? null;
    const keys = insTypeLookupKeys(insType);
    return overlaid.find((row) => this.storedInsMatches(category, row.ins_type, keys)) ?? null;
  }

  /** Merge this write's form fields into lead_details without dropping keys that were not sent. */
  private async saveFormData(leadId: string, snapshot: Record<string, unknown>): Promise<boolean> {
    if (!Object.keys(snapshot).length) return true;
    const { data, error: readError } = await this.supabase
      .from(TABLE_LEAD_DETAILS)
      .select('form_data')
      .eq('lead_id', leadId)
      .maybeSingle();
    if (readError) {
      console.error('LeadsService.saveFormData read', readError.message);
      return false;
    }
    const prev =
      data?.form_data && typeof data.form_data === 'object' && !Array.isArray(data.form_data)
        ? (data.form_data as Record<string, unknown>)
        : {};
    const { error } = await this.supabase.from(TABLE_LEAD_DETAILS).upsert(
      {
        lead_id: leadId,
        form_data: { ...prev, ...snapshot },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'lead_id' },
    );
    if (error) {
      console.error('LeadsService.saveFormData', error.message);
      return false;
    }
    return true;
  }

  /** Replace file_data for a lead and record who uploaded. */
  private async saveFileData(
    leadId: string,
    fileData: Record<string, unknown>,
    uploadedBy: string,
  ): Promise<boolean> {
    const { error } = await this.supabase.from(TABLE_LEAD_DETAILS).upsert(
      {
        lead_id: leadId,
        file_data: fileData,
        uploaded_by: uploadedBy || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'lead_id' },
    );
    if (error) {
      console.error('LeadsService.saveFileData', error.message);
      return false;
    }
    return true;
  }

  /** Recalc partner wallet from approved leads. */
  private async reconcileAgentWallet(agentId: unknown): Promise<void> {
    const uid = String(agentId ?? '').trim();
    if (!uid) return;
    await this.walletService.reconcileByUserId(uid);
  }

  private async syncWalletsForLeadChange(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ): Promise<void> {
    if (!isApprovedLeadStatus(before.status) && !isApprovedLeadStatus(after.status)) {
      return;
    }
    const agents = new Set<string>();
    const oldAgent = String(before.agent_id ?? '').trim();
    const newAgent = String(after.agent_id ?? '').trim();
    if (oldAgent) agents.add(oldAgent);
    if (newAgent) agents.add(newAgent);
    for (const agentId of agents) {
      await this.reconcileAgentWallet(agentId);
    }
  }

  private isAdminActor(actor?: LeadMutationActor | null): boolean {
    return String(actor?.role ?? '').trim().toLowerCase() === 'admin';
  }

  private async safeLeads(rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    return this.overlayFormRows(rows.map((r) => toSafeLeadRow(r)));
  }

  /** IP only on the critical path — geo is filled async after write. */
  private ipFields(clientIp?: string | null): { ip?: string } {
    const ip = String(clientIp ?? '').trim().slice(0, 45);
    return ip ? { ip } : {};
  }

  /** Public apply is verified without OTP. Send the one-time KYC WhatsApp from form save. */
  private notifyPublicApply(
    lead: Record<string, unknown> | null | undefined,
    mobile: string,
    name: string,
  ): void {
    if (!lead) return;
    this.notifyApplicationWhatsapp(
      { ...lead, full_name: name || lead.full_name, mobile_number: mobile, otp_verified: true },
      mobile,
      name,
    );
  }

  /**
   * After apply/create:
   * - loans → KYC start template
   * - credit_card / insurance → submit confirmation (no KYC)
   */
  private notifyApplicationWhatsapp(
    lead: Record<string, unknown> | null | undefined,
    fallbackPhone = '',
    fallbackName = '',
  ): void {
    if (!lead) return;
    const category = normalizeStoredCategory(String(lead.category ?? ''));
    const phone = String(lead.mobile_number ?? lead.mobileNumber ?? fallbackPhone ?? '');
    const name = String(lead.full_name ?? lead.fullName ?? fallbackName ?? '');
    const insType = lead.ins_type != null ? String(lead.ins_type) : null;
    const againstCar = category === 'loan_against_car';
    if (isStoredLoanCategory(category) || againstCar) {
      this.whatsapp.notifyApplicationKycStart({
        leadId: String(lead.id ?? ''),
        phone,
        name,
        category,
        insType,
        vehicleCategory: againstCar
          ? 'used_car'
          : String(lead.vehicle_category ?? lead.vehicleCategory ?? ''),
        employment: kycEmploymentBucket(
          String(lead.employment_type ?? lead.employmentType ?? ''),
        ),
      });
      return;
    }
    if (category === 'credit_card') {
      const kind = storedCreditCardKind(String(lead.credit_card_kind ?? lead.creditCardKind ?? ''));
      if (!String(lead.id ?? '').trim() || !kind) return;
      this.whatsapp.notifyApplyConfirm({
        phone,
        name,
        category,
        insType,
        creditCardKind: kind,
      });
      return;
    }
    if (category === 'insurance') {
      this.whatsapp.notifyApplyConfirm({
        phone,
        name,
        category,
        insType,
      });
    }
  }

  /** Background geo fill from the saved visitor IP — never throws into apply/start. */
  private scheduleIpLocationFill(leadId: string | undefined | null, clientIp?: string | null): void {
    const id = leadId != null ? String(leadId).trim() : '';
    const ip = String(clientIp ?? '').trim().slice(0, 45);
    if (!id || !ip) return;

    void (async () => {
      try {
        const location = await resolveIpLocation(ip);
        if (!location) return;
        await this.leads.update({ ip_location: location }).eq('id', id);
      } catch (err) {
        if (process.env.NODE_ENV !== 'production') {
          console.error('scheduleIpLocationFill', err);
        }
      }
    })();
  }

  private missingColumnFromError(message: string | undefined): string | null {
    if (!message) return null;
    // PostgREST: Could not find the 'ip_location' column of 'leads' in the schema cache
    const m = message.match(/'([^']+)' column/i) ?? message.match(/column "?([a-z_][a-z0-9_]*)"?/i);
    return m?.[1] ?? null;
  }

  /** Insert with automatic drop of payload keys DB schema does not have yet. */
  private async insertLead(
    payload: Record<string, unknown>,
    logLabel: string,
  ): Promise<{ data: Record<string, unknown> | null; errorMessage?: string }> {
    const formSnapshot = pickLeadFormFields(payload);
    let body = { ...payload };
    for (let attempt = 0; attempt < 20; attempt++) {
      const { data, error } = await this.leads.insert(body).select().single();
      if (!error) {
        const row = (data as Record<string, unknown>) ?? null;
        const leadId = String(row?.id ?? '').trim();
        if (leadId && !(await this.saveFormData(leadId, formSnapshot))) {
          return { data: null, errorMessage: 'Could not save lead details' };
        }
        return { data: row ? overlayLeadForm(row, formSnapshot) : null };
      }
      const col = this.missingColumnFromError(error.message);
      if (isLeadFormColumn(col)) {
        body = stripLeadFormFields(body);
        continue;
      }
      if (this.keepMissingColumn(col)) {
        console.error(`${logLabel}: leads.${col} column is missing`);
        return { data: null, errorMessage: error.message };
      }
      if (col && Object.prototype.hasOwnProperty.call(body, col)) {
        console.error(`${logLabel}: missing column "${col}", retrying without it`);
        const next = { ...body };
        delete next[col];
        body = next;
        continue;
      }
      console.error(logLabel, error.message, redactSensitiveLeadPayload(body));
      return { data: null, errorMessage: error.message };
    }
    return { data: null, errorMessage: 'Insert failed after schema retries' };
  }

  private async updateLeadRow(
    id: string,
    payload: Record<string, unknown>,
    logLabel: string,
  ): Promise<{ data: Record<string, unknown> | null; errorMessage?: string }> {
    const formSnapshot = pickLeadFormFields(payload);
    let body = { ...payload };
    for (let attempt = 0; attempt < 20; attempt++) {
      const { data, error } = await this.leads
        .update(body)
        .eq('id', id)
        .eq('is_active', true)
        .select()
        .single();
      if (!error) {
        if (!(await this.saveFormData(id, formSnapshot))) {
          return { data: null, errorMessage: 'Could not save lead details' };
        }
        const row = (data as Record<string, unknown>) ?? null;
        return { data: row ? await this.overlayForm(overlayLeadForm(row, formSnapshot)) : null };
      }
      const col = this.missingColumnFromError(error.message);
      if (isLeadFormColumn(col)) {
        body = stripLeadFormFields(body);
        continue;
      }
      if (this.keepMissingColumn(col)) {
        console.error(`${logLabel}: leads.${col} column is missing`);
        return { data: null, errorMessage: error.message };
      }
      if (col && Object.prototype.hasOwnProperty.call(body, col)) {
        console.error(`${logLabel}: missing column "${col}", retrying without it`);
        const next = { ...body };
        delete next[col];
        body = next;
        continue;
      }
      console.error(logLabel, error.message, redactSensitiveLeadPayload(body));
      return { data: null, errorMessage: error.message };
    }
    return { data: null, errorMessage: 'Update failed after schema retries' };
  }

  /** Consent must stay on leads. Form answers are stripped into lead_details instead. */
  private keepMissingColumn(col: string | null): boolean {
    return col === 'consent_accepted';
  }

  private loanProfileColumns(dto: {
    category?: string | null;
    vehicleCategory?: string | null;
    cibilBand?: string | null;
    hasExistingEmi?: boolean | null;
    totalMonthlyEmi?: number | null;
    carDetails?: string | null;
    vehicleRc?: string | null;
    existingCarLoan?: boolean | null;
  }): Record<string, unknown> {
    const vehicle = isVehicleLoanCategory(dto.category);
    const noEmi = vehicle || dto.hasExistingEmi === false;
    const vehicleCategory = String(dto.vehicleCategory ?? '')
      .trim()
      .toLowerCase();
    const usedCar = vehicle && vehicleCategory === 'used_car';
    const rc = String(dto.vehicleRc ?? '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    return {
      cibil_band: usedCar ? null : storedCibilBand(dto.cibilBand),
      has_existing_emi: vehicle ? false : dto.hasExistingEmi === true,
      total_monthly_emi: noEmi ? 0 : Math.round(Number(dto.totalMonthlyEmi)),
      vehicle_category: vehicle && vehicleCategory ? vehicleCategory : null,
      car_details: usedCar ? String(dto.carDetails ?? '').trim() || null : null,
      vehicle_rc: usedCar && rc ? rc : null,
      existing_car_loan: usedCar ? dto.existingCarLoan === true : null,
    };
  }

  /** Public apply: amount must sit inside that product's limit_start / limit_end. */
  private async publicLoanAmounts(
    category: string,
    dto: { requiredAmount?: number | null; loanAmt?: string | null },
  ): Promise<
    | { ok: true; amounts: { requiredAmount: number | null; loanAmt: string | null } }
    | { ok: false; message: string }
    | null
  > {
    if (!isStoredLoanCategory(category)) return null;
    const amounts = resolvePersonalLoanAmounts({
      requiredAmount: dto.requiredAmount,
      loanAmt: dto.loanAmt,
    });
    const bounds = await this.servicesService.amountBoundsBySlug(category.replace(/_/g, '-'));
    const amtErr = personalLoanAmountError(amounts.requiredAmount, effectiveLoanAmountBounds(category, bounds));
    if (amtErr) return { ok: false, message: amtErr };
    return { ok: true, amounts };
  }

  private storedOtpVerified(lead: Record<string, unknown>): boolean {
    const v = lead.otp_verified;
    return v === true || v === 1 || v === 'true';
  }

  private async withOtpVerified(
    leads: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    if (!leads.length) return [];

    const unverified = leads.filter((l) => !this.storedOtpVerified(l));
    const mobiles = unverified.map((l) => String(l.mobile_number ?? ''));
    const verifiedAtByMobile = mobiles.length
      ? await this.otpService.getVerifiedAtByMobiles(mobiles)
      : new Map<string, string[]>();
    // Allow 2 minutes skew so OTP completed just before lead insert still counts.
    const SKEW_MS = 2 * 60 * 1000;

    return leads.map((lead) => {
      if (this.storedOtpVerified(lead)) {
        return { ...lead, otp_verified: true };
      }
      const mobile = String(lead.mobile_number ?? '').trim();
      const createdRaw = String(lead.created_at ?? '').trim();
      const createdMs = createdRaw ? Date.parse(createdRaw) : NaN;
      const times = verifiedAtByMobile.get(mobile) ?? [];
      const otp_verified =
        times.length > 0 &&
        (!Number.isFinite(createdMs) ||
          times.some((at) => {
            const t = Date.parse(at);
            return Number.isFinite(t) && t >= createdMs - SKEW_MS;
          }));
      return { ...lead, otp_verified };
    });
  }

  /**
   * Same mobile + same product. PAN is not checked.
   * Newest real lead wins: approved allows another apply, rejected blocks forever,
   * any other open status blocks and the caller shows that status.
   * Insurance types (life / health / motor) are separate products.
   */
  async findBlockingSameCategoryLead(
    mobileNumber: string,
    category?: string | null,
    insType?: string | null,
    ignoreLeadId?: string,
  ): Promise<Record<string, unknown> | null> {
    const mobile = mobileNumber.trim();
    if (!mobile) return null;
    const cat = normalizeStoredCategory(category);
    const ins = normalizeStoredInsType(cat, insType);
    const ignore = String(ignoreLeadId ?? '').trim();

    const q = this.leads
      .select()
      .eq('mobile_number', mobile)
      .in('category', categoryLookupKeys(cat))
      .eq('is_active', true);
    const { data, error } = await q.order('created_at', { ascending: false }).limit(20);
    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.findBlockingSameCategoryLead', error.message);
      }
      return null;
    }

    const rows = await this.overlayFormRows((data as Record<string, unknown>[]) || []);
    const insKeys = cat === 'insurance' && ins ? insTypeLookupKeys(ins) : null;
    for (const row of rows) {
      if (ignore && String(row.id ?? '').trim() === ignore) continue;
      if (insKeys && !this.storedInsMatches(cat, row.ins_type, insKeys)) continue;
      if (isDraftLead(row)) continue;
      if (isApprovedLeadStatus(row.status)) return null;
      return row;
    }
    return null;
  }

  private writeFailure(errorMessage?: string): {
    ok: false;
    message: string;
    code?: string;
  } {
    return {
      ok: false,
      message: mapLeadWriteError(errorMessage),
      code: leadWriteErrorCode(errorMessage),
    };
  }

  async evaluateApplicationGates(input: {
    mobileNumber: string;
    category?: string | null;
    insType?: string | null;
    ignoreLeadId?: string;
  }): Promise<{
    allowed: boolean;
    message?: string;
    code?: string;
    status?: string;
    statusLabel?: string;
    category?: string;
    categoryLabel?: string;
    insType?: string | null;
  }> {
    const category = normalizeStoredCategory(input.category);
    let ins = normalizeStoredInsType(category, input.insType);
    if (category === 'insurance' && !ins) {
      return {
        allowed: false,
        message: 'Please select insurance type.',
        category,
        categoryLabel: categoryLabel(category),
      };
    }
    if (category === 'insurance' && ins) {
      const stored = await this.servicesService.resolveInsuranceTypeSlug(ins);
      if (!stored) {
        return {
          allowed: false,
          message: 'Invalid insurance type.',
          category,
          categoryLabel: categoryLabel(category),
        };
      }
      ins = stored;
    }

    const blocking = await this.findBlockingSameCategoryLead(
      input.mobileNumber,
      category,
      ins,
      input.ignoreLeadId,
    );
    if (blocking) {
      const status =
        String(blocking.status ?? 'pending').trim().toLowerCase() || 'pending';
      return {
        allowed: false,
        message: blockingApplicationMessage(blocking),
        code: CODE_PHONE_PRODUCT_BLOCKED,
        status,
        statusLabel: statusLabel(status),
        category,
        categoryLabel: productLabel(blocking),
        insType: normalizeStoredInsType(category, String(blocking.ins_type ?? ins ?? '')),
      };
    }

    return { allowed: true, category, insType: ins };
  }

  async getByMobile(mobileNumber: string): Promise<Record<string, unknown> | null> {
    const mobile = mobileNumber.trim();
    const { data, error } = await this.leads
      .select()
      .eq('mobile_number', mobile)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.getByMobile', error);
      }
      return null;
    }

    return this.overlayForm((data as Record<string, unknown>) ?? null);
  }

  async getById(id: string): Promise<Record<string, unknown> | null> {
    const { data, error } = await this.leads
      .select()
      .eq('id', id.trim())
      .eq('is_active', true)
      .maybeSingle();
    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.getById', error);
      }
      return null;
    }
    return this.overlayForm((data as Record<string, unknown>) ?? null);
  }

  /** All active leads for a mobile (newest first). Used by customer track status. */
  async listByMobile(
    mobileNumber: string,
    opts: { includeOtpVerified?: boolean } = {},
  ): Promise<Record<string, unknown>[]> {
    const mobile = mobileNumber.trim();
    const { data, error } = await this.leads
      .select()
      .eq('mobile_number', mobile)
      .eq('is_active', true)
      .order('created_at', { ascending: false });

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.listByMobile', error);
      }
      return [];
    }

    const leads = (data as Record<string, unknown>[]) || [];
    if (opts.includeOtpVerified === false) {
      return await this.safeLeads(leads);
    }
    const withOtp = await this.withOtpVerified(leads);
    return await this.safeLeads(withOtp);
  }

  async getByPan(pan: string): Promise<Record<string, unknown> | null> {
    const panUpper = normalizePan(pan);
    if (!isValidPanFormat(panUpper)) return null;

    const digest = hashPan(panUpper);
    const byHash = await this.leads
      .select()
      .eq('pan_hash', digest)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!byHash.error && byHash.data) {
      return this.overlayForm(byHash.data as Record<string, unknown>);
    }

    // Legacy plaintext rows (pre-migration): lookup then stop returning plaintext via callers.
    const { data, error } = await this.leads
      .select()
      .eq('pan', panUpper)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.getByPan', error.message);
      }
      return null;
    }

    return this.overlayForm((data as Record<string, unknown>) ?? null);
  }

  /** Active lead for this mobile + product (+ insurance subtype when set). */
  async getByMobileAndCategory(
    mobileNumber: string,
    category: string,
    insType?: string | null,
  ): Promise<Record<string, unknown> | null> {
    const mobile = mobileNumber.trim();
    const cat = normalizeStoredCategory(category);
    const ins = normalizeStoredInsType(cat, insType);
    const q = this.leads
      .select()
      .eq('mobile_number', mobile)
      .in('category', categoryLookupKeys(cat))
      .eq('is_active', true);
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.getByMobileAndCategory', error);
      }
      return null;
    }

    return this.pickCategoryRow((data as Record<string, unknown>[]) || [], cat, ins);
  }

  /** Active lead for this PAN + product (+ insurance subtype when set). */
  async getByPanAndCategory(
    pan: string,
    category: string,
    insType?: string | null,
  ): Promise<Record<string, unknown> | null> {
    const panUpper = normalizePan(pan);
    if (!isValidPanFormat(panUpper)) return null;
    const cat = normalizeStoredCategory(category);
    const ins = normalizeStoredInsType(cat, insType);
    const digest = hashPan(panUpper);

    const byHash = this.leads
      .select()
      .eq('pan_hash', digest)
      .in('category', categoryLookupKeys(cat))
      .eq('is_active', true);
    const hashed = await byHash
      .order('created_at', { ascending: false })
      .limit(20);

    if (!hashed.error && hashed.data?.length) {
      return this.pickCategoryRow(hashed.data as Record<string, unknown>[], cat, ins);
    }

    const byPan = this.leads
      .select()
      .eq('pan', panUpper)
      .in('category', categoryLookupKeys(cat))
      .eq('is_active', true);
    const { data, error } = await byPan
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.getByPanAndCategory', error.message);
      }
      return null;
    }

    return this.pickCategoryRow((data as Record<string, unknown>[]) || [], cat, ins);
  }

  /**
   * Create lead after OTP.
   * One mobile can hold one open application per product. Approved can apply again. Rejected cannot.
   */
  async applyLead(dto: CreateLeadDto, meta?: { clientIp?: string | null }): Promise<{
    ok: boolean;
    lead?: Record<string, unknown>;
    message?: string;
    code?: string;
  }> {
    const nameErr = leadFullNameError(dto.fullName);
    if (nameErr) return { ok: false, message: nameErr };

    const mobile = dto.mobileNumber.trim();
    const categoryEarly = normalizeStoredCategory(dto.category);
    const fdCardLite = categoryEarly === 'credit_card' && storedCreditCardKind(dto.creditCardKind) === 'fd';
    const balanceTransfer = categoryEarly === 'balance_transfer_topup';
    const panUpper = fdCardLite || balanceTransfer
      ? fdCreditPlaceholderPan(mobile)
      : normalizePan(dto.pan);
    if (!isValidPanFormat(panUpper)) {
      return { ok: false, message: 'Invalid PAN format.' };
    }

    const pin = String(dto.pincode ?? '').replace(/\D/g, '');
    let balanceTransferForm: Record<string, string> | null = null;
    if (balanceTransfer) {
      const prepared = prepareBalanceTransferLead(
        {
          loanType: dto.loanType,
          bank: dto.bank,
          balance: dto.balance,
          rate: dto.rate,
          topup: dto.topup,
          emiDuration: dto.emiDuration,
          emiTrack: dto.emiTrack,
          employment: dto.employment,
          income: dto.income,
        },
        pin,
      );
      if (!prepared.ok) return { ok: false, message: prepared.message };
      balanceTransferForm = prepared.form;
    } else if (!fdCardLite && !/^[1-9][0-9]{5}$/.test(pin)) {
      return { ok: false, message: 'Enter a valid 6-digit Indian pincode.' };
    }
    if (dto.consentAccepted !== true) {
      return {
        ok: false,
        message: 'Please agree to the T&C and Privacy Policy to continue.',
      };
    }

    const category = normalizeStoredCategory(dto.category);
    let ins = normalizeStoredInsType(category, dto.insType);
    if (isVehicleLoanCategory(category)) {
      const vehicleCategory = await this.servicesService.resolveVehicleCategory(dto.vehicleCategory);
      if (!vehicleCategory) return { ok: false, message: 'Select vehicle category.' };
      dto.vehicleCategory = vehicleCategory;
      dto.hasExistingEmi = false;
      dto.totalMonthlyEmi = 0;
    }
    if (isStoredLoanCategory(category)) {
      const empErr = personalLoanEmploymentError(dto);
      if (empErr) return { ok: false, message: empErr };
    }
    if (category === 'insurance' && !ins) {
      return { ok: false, message: 'Please select insurance type.' };
    }

    // Prefer exact product match; fall back to untyped insurance draft for upgrade.
    const [byMobileHit, agentId] = await Promise.all([
      this.getByMobileAndCategory(mobile, category, ins),
      this.usersService.getIdByReferralCode(dto.referralCode),
    ]);
    let byMobile = byMobileHit;
    if ((!byMobile || !isDraftLead(byMobile)) && category === 'insurance' && ins) {
      const draftAny = await this.getByMobileAndCategory(mobile, category, null);
      if (draftAny && isDraftLead(draftAny)) {
        byMobile = draftAny;
      }
    }

    const gates = await this.evaluateApplicationGates({
      mobileNumber: mobile,
      category,
      insType: ins,
      ignoreLeadId:
        byMobile && isDraftLead(byMobile) && byMobile.id
          ? String(byMobile.id)
          : undefined,
    });
    if (!gates.allowed) {
      return {
        ok: false,
        message: gates.message,
        code: gates.code,
      };
    }
    if (gates.insType) ins = gates.insType;

    let panFields: ReturnType<typeof panStorageFields>;
    try {
      panFields = panStorageFields(panUpper);
    } catch {
      return { ok: false, message: 'Invalid PAN format.' };
    }

    const payload: Record<string, unknown> = {
      ...panFields,
      mobile_number: mobile,
      full_name: dto.fullName.trim(),
      email: dto.email?.trim() || null,
      pincode: pin || null,
      required_amount: dto.requiredAmount || null,
      category,
      status: 'pending',
      is_active: true,
      otp_verified: true,
      consent_accepted: true,
      ...(balanceTransferForm ?? {}),
    };

    // Public apply: never trust client-supplied userId (referral via code only).
    if (agentId) payload.agent_id = agentId;
    const refCode = String(dto.referralCode ?? '').trim().toUpperCase();
    // Admin share code: mark source for CRM; do not set agent_id (no partner commission).
    if (!agentId && refCode === 'AZADMIN') {
      payload.apply_source = 'admin_share';
      payload.apply_ref = 'AZADMIN';
    }
    Object.assign(payload, this.ipFields(meta?.clientIp));
    const publicLoan = await this.publicLoanAmounts(category, dto);
    if (publicLoan && !publicLoan.ok) return { ok: false, message: publicLoan.message };
    if (publicLoan?.ok) {
      const profileErr = loanProfileError(dto);
      if (profileErr) return { ok: false, message: profileErr };
      const notEligible = loanNotEligibleMessage(dto);
      if (notEligible) return { ok: false, message: notEligible, code: 'LOAN_NOT_ELIGIBLE' };
      payload.required_amount = publicLoan.amounts.requiredAmount;
      payload.loan_amt = publicLoan.amounts.loanAmt;
      payload.net_monthly_income = dto.netMonthlyIncome;
      const employment = storedEmploymentType(dto.employmentType);
      if (employment) payload.employment_type = employment;
      Object.assign(payload, this.loanProfileColumns(dto));
    }
    if (category === 'insurance') {
      payload.required_amount = null;
      payload.loan_amt = null;
      payload.ins_type = ins;
    } else if (category === 'credit_card') {
      const cardErr = creditCardProfileError(dto);
      if (cardErr) return { ok: false, message: cardErr };
      const notEligible = loanNotEligibleMessage(dto);
      if (notEligible) return { ok: false, message: notEligible, code: 'LOAN_NOT_ELIGIBLE' };
      payload.required_amount = null;
      payload.loan_amt = null;
      payload.ins_type = null;
      Object.assign(payload, creditCardLeadColumns(dto), creditCardWorkColumns(dto));
    }

    // Upgrade OTP/start draft for this category only — never overwrite another product.
    // Approved prior lead stays; only drafts are upgraded.
    if (byMobile && isDraftLead(byMobile) && byMobile.id) {
      try {
        const loanAmounts = publicLoan?.ok ? publicLoan.amounts : null;
        const updated = await this.updateById(String(byMobile.id), {
          pan: panUpper,
          fullName: dto.fullName.trim(),
          email: dto.email,
          pincode: dto.pincode,
          requiredAmount:
            category === 'insurance' || category === 'credit_card'
              ? null
              : (loanAmounts?.requiredAmount ?? dto.requiredAmount),
          category,
          status: 'pending',
          loanAmt:
            category === 'insurance' || category === 'credit_card'
              ? null
              : loanAmounts
                ? loanAmounts.loanAmt
                : undefined,
          insType: category === 'insurance' ? ins : null,
          creditCardKind: category === 'credit_card' ? dto.creditCardKind : undefined,
          fdAmount: category === 'credit_card' ? dto.fdAmount : undefined,
          netMonthlyIncome: loanAmounts
            ? dto.netMonthlyIncome ?? null
            : category === 'credit_card'
              ? dto.netMonthlyIncome ?? null
              : null,
          employmentType: loanAmounts
            ? dto.employmentType
            : category === 'credit_card'
              ? dto.employmentType
              : undefined,
          cibilBand: loanAmounts
            ? dto.cibilBand
            : category === 'credit_card'
              ? dto.cibilBand
              : undefined,
          hasExistingEmi: loanAmounts
            ? dto.hasExistingEmi
            : category === 'credit_card'
              ? dto.hasExistingEmi
              : undefined,
          totalMonthlyEmi: loanAmounts
            ? dto.totalMonthlyEmi
            : category === 'credit_card'
              ? dto.totalMonthlyEmi
              : undefined,
          vehicleCategory: loanAmounts ? dto.vehicleCategory : null,
          clientIp: meta?.clientIp ?? undefined,
          agentId: !byMobile.agent_id && agentId ? agentId : undefined,
          consentAccepted: true,
          otpVerified: true,
          ...(balanceTransferForm ?? {}),
        });
        if (!updated) {
          return {
            ok: false,
            message: mapLeadWriteError('update draft failed'),
          };
        }
        const draftRef = String(dto.referralCode ?? '').trim().toUpperCase();
        if (!byMobile.agent_id && !agentId && draftRef === 'AZADMIN') {
          await this.saveFormData(String(byMobile.id), {
            apply_source: 'admin_share',
            apply_ref: 'AZADMIN',
          });
        }
        this.scheduleIpLocationFill(String(byMobile.id), meta?.clientIp);
        this.notifyPublicApply(updated, mobile, dto.fullName.trim());
        return { ok: true, lead: updated };
      } catch (err) {
        if (err instanceof LeadRuleError) {
          return { ok: false, message: err.message, code: err.code };
        }
        throw err;
      }
    }

    const { data, errorMessage } = await this.insertLead(payload, 'LeadsService.applyLead');
    if (!data) {
      return this.writeFailure(errorMessage);
    }

    const lead = data;
    if (lead.id) {
      this.scheduleIpLocationFill(String(lead.id), meta?.clientIp);
    }
    this.notifyPublicApply(lead, mobile, dto.fullName.trim());
    return { ok: true, lead: this.safeLead({ ...lead, otp_verified: true })! };
  }

  /** Same loan profile and eligibility as the public form. No OTP. */
  private readPortalLoan(dto: {
    category?: string | null;
    netMonthlyIncome?: number | null;
    employmentType?: string | null;
    cibilBand?: string | null;
    hasExistingEmi?: boolean | null;
    totalMonthlyEmi?: number | null;
  }):
    | { ok: true }
    | { ok: false; message: string; field?: string; code?: string } {
    if (!isStoredLoanCategory(normalizeStoredCategory(dto.category))) {
      return { ok: true };
    }
    const empErr = personalLoanEmploymentError(dto);
    if (empErr) {
      return {
        ok: false,
        field: /income/i.test(empErr) ? 'netMonthlyIncome' : 'employmentType',
        message: empErr,
      };
    }
    const profileErr = loanProfileError(dto);
    if (profileErr) {
      const field = /cibil score/i.test(profileErr)
        ? 'cibilBand'
        : /car model/i.test(profileErr)
          ? 'carDetails'
          : /rc number/i.test(profileErr)
            ? 'vehicleRc'
            : /existing car loan/i.test(profileErr)
              ? 'existingCarLoan'
              : /already running/i.test(profileErr)
                ? 'hasExistingEmi'
                : 'totalMonthlyEmi';
      return { ok: false, field, message: profileErr };
    }
    const notEligible = loanNotEligibleMessage(dto);
    if (notEligible) return { ok: false, message: notEligible, code: 'LOAN_NOT_ELIGIBLE' };
    return { ok: true };
  }

  /**
   * Same PAN / mobile / product rules as create, without inserting a lead.
   */
  async validateAdminCreate(dto: AdminCreateLeadDto): Promise<
    | { ok: true }
    | { ok: false; message: string; field?: string; code?: string }
  > {
    const panUpper = normalizePan(dto.pan);
    if (!isValidPanFormat(panUpper)) {
      return { ok: false, field: 'pan', message: 'Invalid PAN format.' };
    }

    const nameErr = leadFullNameError(dto.fullName);
    if (nameErr) return { ok: false, message: nameErr };

    const category = normalizeStoredCategory(dto.category || 'personal_loan');
    if (isVehicleLoanCategory(category)) {
      const vehicleCategory = await this.servicesService.resolveVehicleCategory(dto.vehicleCategory);
      if (!vehicleCategory) {
        return { ok: false, field: 'vehicleCategory', message: 'Select vehicle category.' };
      }
      dto.vehicleCategory = vehicleCategory;
      dto.hasExistingEmi = false;
      dto.totalMonthlyEmi = 0;
    }
    if (isStoredLoanCategory(category)) {
      const profile = this.readPortalLoan(dto);
      if (!profile.ok) {
        return { ok: false, field: profile.field, message: profile.message, code: profile.code };
      }
      const amounts = resolvePersonalLoanAmounts({
        requiredAmount: dto.requiredAmount,
        loanAmt: dto.loanAmt,
      });
      const bounds = await this.servicesService.amountBoundsBySlug(category.replace(/_/g, '-'));
      const amtErr = personalLoanAmountError(amounts.requiredAmount, effectiveLoanAmountBounds(category, bounds));
      if (amtErr) return { ok: false, field: 'requiredAmount', message: amtErr };
    }
    if (category === 'insurance' && !normalizeStoredInsType(category, dto.insType)) {
      return { ok: false, message: 'Please select insurance type.' };
    }
    if (category === 'credit_card') {
      const cardErr = creditCardProfileError(dto);
      if (cardErr) return { ok: false, message: cardErr };
      const notEligible = loanNotEligibleMessage(dto);
      if (notEligible) return { ok: false, message: notEligible, code: 'LOAN_NOT_ELIGIBLE' };
    }

    const pin = String(dto.pincode ?? '').replace(/\D/g, '');
    if (!/^[1-9][0-9]{5}$/.test(pin)) {
      return {
        ok: false,
        field: 'pincode',
        message: pin ? 'Enter a valid 6-digit Indian pincode.' : 'Pincode is required.',
      };
    }

    const gates = await this.evaluateApplicationGates({
      mobileNumber: dto.mobileNumber,
      category,
      insType: category === 'insurance' ? dto.insType ?? null : null,
    });
    if (!gates.allowed) {
      return {
        ok: false,
        field: 'mobileNumber',
        message: gates.message || MSG_PHONE_PRODUCT_BLOCKED,
        code: gates.code,
      };
    }

    return { ok: true };
  }

  async create(
    dto: CreateLeadDto,
    meta?: {
      clientIp?: string | null;
      agentId?: string | null;
      skipEligibility?: boolean;
      /** Panel apply already ran validateAdminCreate — skip repeat gates/amount work. */
      preValidated?: boolean;
      /** Extra form_data keys written in the same lead_details upsert as create. */
      panelFormExtras?: Record<string, unknown>;
      /** Admin/partner multi-step apply — do not send KYC / apply WhatsApp templates. */
      skipWhatsapp?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const panUpper = normalizePan(dto.pan);
    if (!isValidPanFormat(panUpper)) {
      return null;
    }

    const category = normalizeStoredCategory(dto.category || 'personal_loan');
    if (isVehicleLoanCategory(category)) {
      if (!meta?.preValidated) {
        const vehicleCategory = await this.servicesService.resolveVehicleCategory(dto.vehicleCategory);
        if (!vehicleCategory) throw new LeadRuleError('Select vehicle category.');
        dto.vehicleCategory = vehicleCategory;
      }
      dto.hasExistingEmi = false;
      dto.totalMonthlyEmi = 0;
    }
    if (!meta?.preValidated) {
      if (meta?.skipEligibility) {
        const empErr = personalLoanEmploymentError(dto);
        if (empErr) {
          throw new LeadRuleError(empErr);
        }
      } else {
        const portalLoan = this.readPortalLoan(dto);
        if (!portalLoan.ok) {
          throw new LeadRuleError(portalLoan.message, portalLoan.code);
        }
      }

      const nameErr = leadFullNameError(dto.fullName);
      if (nameErr) throw new LeadRuleError(nameErr);
    }

    const gates = meta?.preValidated
      ? {
          allowed: true as const,
          category,
          insType: normalizeStoredInsType(category, dto.insType),
        }
      : await this.evaluateApplicationGates({
          mobileNumber: dto.mobileNumber,
          category,
          insType: dto.insType,
        });
    if (!gates.allowed) {
      throw new LeadRuleError(
        gates.message || MSG_PHONE_PRODUCT_BLOCKED,
        gates.code,
      );
    }

    let panFields: ReturnType<typeof panStorageFields>;
    try {
      panFields = panStorageFields(panUpper);
    } catch {
      return null;
    }

    const payload: Record<string, unknown> = {
      ...panFields,
      mobile_number: dto.mobileNumber.trim(),
      full_name: dto.fullName.trim(),
      email: dto.email?.trim() || null,
      pincode: dto.pincode?.trim() || null,
      required_amount:
        category === 'insurance' || category === 'credit_card' ? null : dto.requiredAmount || null,
      category,
      status: 'pending',
      is_active: true,
      // Partner or admin add-lead: verified and consent are yes by default.
      otp_verified: true,
      consent_accepted: true,
    };

    // Public/admin insert: never trust client-supplied userId (commission IDOR).
    // Partner app passes agentId from the session token. Public apply uses referralCode.
    const forcedAgent = meta?.agentId?.trim();
    if (forcedAgent) {
      payload.agent_id = forcedAgent;
    } else {
      const agentId = await this.usersService.getIdByReferralCode(dto.referralCode);
      if (agentId) payload.agent_id = agentId;
    }
    const refCode = String(dto.referralCode ?? '').trim().toUpperCase();
    if (!payload.agent_id && refCode === 'AZADMIN') {
      payload.apply_source = 'admin_share';
      payload.apply_ref = 'AZADMIN';
    }
    Object.assign(payload, this.ipFields(meta?.clientIp));

    if (isStoredLoanCategory(category)) {
      const amounts = resolvePersonalLoanAmounts({
        requiredAmount: dto.requiredAmount,
        loanAmt: dto.loanAmt,
      });
      if (!meta?.preValidated) {
        const bounds = await this.servicesService.amountBoundsBySlug(category.replace(/_/g, '-'));
        const amtErr = personalLoanAmountError(
          amounts.requiredAmount,
          effectiveLoanAmountBounds(category, bounds),
        );
        if (amtErr) throw new LeadRuleError(amtErr);
      }
      payload.required_amount = amounts.requiredAmount;
      payload.loan_amt = amounts.loanAmt;
      payload.net_monthly_income = dto.netMonthlyIncome;
      const employment = storedEmploymentType(dto.employmentType);
      if (employment) payload.employment_type = employment;
      Object.assign(payload, this.loanProfileColumns(dto));
    }
    if (category === 'insurance' && (gates.insType || dto.insType)) {
      payload.ins_type = gates.insType || dto.insType;
    }
    if (category === 'credit_card') {
      if (dto.creditCardKind && !meta?.preValidated) {
        const cardErr = creditCardProfileError(dto);
        if (cardErr) throw new LeadRuleError(cardErr);
        const notEligible = loanNotEligibleMessage(dto);
        if (notEligible) throw new LeadRuleError(notEligible, 'LOAN_NOT_ELIGIBLE');
      }
      Object.assign(payload, creditCardLeadColumns(dto), creditCardWorkColumns(dto));
    }

    if (meta?.panelFormExtras && Object.keys(meta.panelFormExtras).length) {
      Object.assign(payload, meta.panelFormExtras);
    }

    const { data, errorMessage } = await this.insertLead(payload, 'LeadsService.create');
    if (!data) {
      console.error('LeadsService.create failed:', errorMessage);
      if (leadWriteErrorCode(errorMessage)) {
        throw new LeadRuleError(mapLeadWriteError(errorMessage), leadWriteErrorCode(errorMessage));
      }
      return null;
    }

    this.scheduleIpLocationFill(data.id != null ? String(data.id) : null, meta?.clientIp);
    if (!meta?.skipWhatsapp) {
      this.notifyApplicationWhatsapp(data, dto.mobileNumber, dto.fullName);
    }
    return this.safeLead({ ...data, otp_verified: true });
  }

  /** Resolve partner/admin share code for public multistep apply (no panel login). */
  async resolvePublicPanelActor(referralCode: string | undefined): Promise<
    | { ok: true; actor: PanelApplyActor; referralCode: string }
    | { ok: false; message: string }
  > {
    const code = String(referralCode ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{6,12}$/.test(code)) {
      return { ok: false, message: 'Open this form from a partner share link.' };
    }
    if (code === 'AZADMIN') {
      return { ok: true, actor: { userId: 'public', role: 'public' }, referralCode: code };
    }
    const agentId = await this.usersService.getActiveIdByReferralCode(code);
    if (!agentId) {
      return { ok: false, message: 'Invalid or inactive partner link.' };
    }
    return { ok: true, actor: { userId: agentId, role: 'agent' }, referralCode: code };
  }

  /**
   * Admin/partner multi-step product apply: lead row + form_data extras + file_data (R2).
   * Business applications with yearly turnover skip salary-floor checks (turnover is the income signal).
   */
  async createPanelApplication(opts: {
    dto: AdminCreateLeadDto;
    body: Record<string, unknown>;
    files: PanelApplyUpload[];
    actor: PanelApplyActor;
    clientIp?: string | null;
  }): Promise<
    | { ok: true; lead: Record<string, unknown> }
    | { ok: false; message: string; field?: string; code?: string }
  > {
    const category = normalizeStoredCategory(opts.dto.category || 'personal_loan');
    const isAgent = String(opts.actor.role ?? '').toLowerCase() === 'agent';
    const skipEligibility =
      category === 'business_loan' && Boolean(String(opts.body.yearly_turnover ?? '').trim());

    if (!String(opts.dto.pan ?? '').trim() && (category === 'credit_card' || category === 'insurance')) {
      opts.dto.pan = fdCreditPlaceholderPan(opts.dto.mobileNumber);
    }

    if (skipEligibility) {
      const income = Number(opts.dto.netMonthlyIncome);
      if (!Number.isFinite(income) || income < 1) {
        opts.dto.netMonthlyIncome = 50_000;
      }
      if (!opts.dto.employmentType) opts.dto.employmentType = 'self_employed';
    }

    if (category === 'loan_against_car' || category === 'balance_transfer_topup') {
      const amount = opts.dto.requiredAmount;
      if (category === 'loan_against_car') {
        const bounds = await this.servicesService.amountBoundsBySlug('loan-against-car');
        const amtErr = personalLoanAmountError(amount ?? null, effectiveLoanAmountBounds(category, bounds));
        if (amtErr) return { ok: false, field: 'requiredAmount', message: amtErr };
      }
    }

    const ready = await this.validateAdminCreate(opts.dto);
    if (!ready.ok) {
      if (!(skipEligibility && ready.code === 'LOAN_NOT_ELIGIBLE')) {
        return {
          ok: false,
          field: ready.field,
          message: ready.message,
          code: ready.code,
        };
      }
    }

    const extras = panelApplyFormExtras(opts.body);
    const referralCode = String(opts.body.referralCode ?? '').trim() || undefined;

    let created: Record<string, unknown> | null;
    try {
      created = await this.create(
        {
          pan: opts.dto.pan,
          mobileNumber: opts.dto.mobileNumber,
          fullName: opts.dto.fullName,
          email: opts.dto.email,
          pincode: opts.dto.pincode,
          requiredAmount: opts.dto.requiredAmount,
          category: opts.dto.category,
          loanAmt: opts.dto.loanAmt,
          insType: opts.dto.insType,
          netMonthlyIncome: opts.dto.netMonthlyIncome,
          employmentType: opts.dto.employmentType,
          cibilBand: opts.dto.cibilBand,
          vehicleCategory: opts.dto.vehicleCategory,
          hasExistingEmi: opts.dto.hasExistingEmi,
          totalMonthlyEmi: opts.dto.totalMonthlyEmi,
          creditCardKind: opts.dto.creditCardKind,
          fdAmount: opts.dto.fdAmount,
          carDetails: opts.dto.carDetails,
          vehicleRc: opts.dto.vehicleRc,
          existingCarLoan: opts.dto.existingCarLoan,
          consentAccepted: true,
          referralCode,
        } as CreateLeadDto,
        {
          clientIp: opts.clientIp,
          agentId: isAgent ? opts.actor.userId : undefined,
          skipEligibility,
          preValidated: true,
          panelFormExtras: extras,
          // Panel CRM apply stays quiet; public partner-web apply notifies like normal apply.
          skipWhatsapp: String(opts.body.apply_channel ?? '').trim().toLowerCase() !== 'partner_web',
        },
      );
    } catch (err) {
      if (err instanceof LeadRuleError) {
        return {
          ok: false,
          field: leadRuleField(err),
          message: err.message,
          code: err.code,
        };
      }
      throw err;
    }

    if (!created?.id) {
      return { ok: false, message: 'Failed to create lead. Check PAN / mobile and try again.' };
    }

    const leadId = String(created.id);

    if (opts.files.length) {
      const uploaded = await uploadPanelApplyFiles({
        leadId,
        files: opts.files,
        passwords: parsePanelApplyPasswords(opts.body),
        filePasswords: parseOtherDocFilePasswords(opts.body),
        actor: opts.actor,
      });
      if (!uploaded.ok) return { ok: false, message: uploaded.error };
      if (!(await this.saveFileData(leadId, uploaded.fileData, opts.actor.userId))) {
        return { ok: false, message: 'Lead saved, but document metadata could not be stored.' };
      }
    } else if (opts.actor.userId) {
      // Still record who submitted the panel form when there are no files (credit card).
      const { error } = await this.supabase
        .from(TABLE_LEAD_DETAILS)
        .upsert(
          {
            lead_id: leadId,
            uploaded_by: opts.actor.userId,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'lead_id' },
        );
      if (error) {
        console.error('LeadsService.createPanelApplication uploaded_by', error.message);
      }
    }

    return { ok: true, lead: { ...created, otp_verified: true } };
  }

  /** Partner app / panel: always pending, always attributed to this agent. */
  async createForPartner(
    dto: AdminCreateLeadDto,
    agentId: string,
  ): Promise<{
    ok: true;
    lead: Record<string, unknown>;
  } | {
    ok: false;
    message: string;
    code?: string;
    field?: string;
  }> {
    const uid = agentId.trim();
    if (!uid) {
      return { ok: false, message: 'Unauthorized' };
    }

    const category = normalizeStoredCategory(dto.category || 'personal_loan');
    const insType = category === 'insurance' ? dto.insType ?? null : null;
    const gates = await this.evaluateApplicationGates({
      mobileNumber: dto.mobileNumber,
      category,
      insType,
    });
    if (!gates.allowed) {
      return {
        ok: false,
        field: 'mobileNumber',
        message: gates.message || MSG_PHONE_PRODUCT_BLOCKED,
        code: gates.code,
      };
    }

    let created: Record<string, unknown> | null;
    try {
      created = await this.create(
        {
          pan: dto.pan,
          mobileNumber: dto.mobileNumber,
          fullName: dto.fullName,
          email: dto.email,
          pincode: dto.pincode,
          requiredAmount: dto.requiredAmount,
          category: dto.category,
          loanAmt: dto.loanAmt,
          insType: dto.insType,
          netMonthlyIncome: dto.netMonthlyIncome,
          employmentType: dto.employmentType,
          cibilBand: dto.cibilBand,
          vehicleCategory: dto.vehicleCategory,
          hasExistingEmi: dto.hasExistingEmi,
          totalMonthlyEmi: dto.totalMonthlyEmi,
          consentAccepted: true,
        },
        { agentId: uid },
      );
    } catch (err) {
      if (err instanceof LeadRuleError) {
        return {
          ok: false,
          field: leadRuleField(err),
          message: err.message,
          code: err.code,
        };
      }
      throw err;
    }

    if (!created?.id) {
      return {
        ok: false,
        message: 'Failed to create lead. Check PAN / mobile and try again.',
      };
    }

    return { ok: true, lead: created };
  }

  /**
   * Supabase/PostgREST returns at most ~1000 rows per request.
   * Page with .range() so admin list/export is not capped at 1000.
   */
  private leadPage(from: number, pageSize: number, filter?: { agentId?: string }) {
    let query = this.leads
      .select()
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .range(from, from + pageSize - 1);
    if (filter?.agentId) query = query.eq('agent_id', filter.agentId);
    return query;
  }

  private async fetchActiveLeadsPaged(
    filter?: { agentId?: string },
  ): Promise<Record<string, unknown>[]> {
    const pageSize = 1000;
    const out: Record<string, unknown>[] = [];
    for (let from = 0; from < 100_000; from += pageSize * 2) {
      const results = await Promise.all([
        this.leadPage(from, pageSize, filter),
        this.leadPage(from + pageSize, pageSize, filter),
      ]);
      let stop = false;
      for (const { data, error } of results) {
        if (error) {
          console.error('LeadsService.fetchActiveLeadsPaged', error.message);
          stop = true;
          break;
        }
        const rows = (data as Record<string, unknown>[]) || [];
        out.push(...rows);
        if (rows.length < pageSize) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }
    return out;
  }

  /** Drop empty values so the leads page sends a smaller payload. */
  private compactListRow(row: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      if (value == null || value === '') continue;
      out[key] = value;
    }
    return out;
  }

  /**
   * Form data, OTP, and partner name load together.
   * IP city lookup is not on this path — it used to hold the whole page.
   */
  private async presentLeadList(
    leads: Record<string, unknown>[],
    opts?: { partnerSource?: boolean },
  ): Promise<Record<string, unknown>[]> {
    if (!leads.length) return [];
    const partnerSource = opts?.partnerSource !== false;
    const [withOtp, withForm, withPartner] = await Promise.all([
      this.withOtpVerified(leads),
      this.overlayFormRows(leads),
      partnerSource ? this.enrichWithPartnerSource(leads) : Promise.resolve(leads),
    ]);
    const otpById = new Map(withOtp.map((row) => [String(row.id ?? ''), row.otp_verified]));
    const sourceById = new Map(
      withPartner.map((row) => [
        String(row.id ?? ''),
        { lead_source: row.lead_source, partner_name: row.partner_name },
      ]),
    );
    return withForm.map((row) => {
      const id = String(row.id ?? '');
      const source = sourceById.get(id);
      const merged: Record<string, unknown> = {
        ...row,
        otp_verified: otpById.get(id) ?? row.otp_verified,
      };
      if (partnerSource) {
        merged.lead_source = source?.lead_source ?? 'Direct';
        merged.partner_name = source?.partner_name ?? null;
      }
      return this.compactListRow(toSafeLeadRow(merged));
    });
  }

  /** Fill missing IP cities after the list is already on its way. */
  private kickGeoFill(rows: Record<string, unknown>[]): void {
    if (this.geoFillRunning) return;
    const missing = rows.some((row) => {
      const ip = String(row.ip ?? '').trim();
      return Boolean(ip) && !String(row.ip_location ?? '').trim();
    });
    if (!missing) return;
    this.geoFillRunning = true;
    void this.enrichMissingIpLocations(rows)
      .catch((err) => console.error('LeadsService.kickGeoFill', err))
      .finally(() => {
        this.geoFillRunning = false;
      });
  }

  async getAll(): Promise<Record<string, unknown>[]> {
    const leads = await this.fetchActiveLeadsPaged();
    const rows = await this.presentLeadList(leads);
    this.kickGeoFill(rows);
    return rows;
  }

  /** Admin Excel export. Decrypts PAN for the file only. Plaintext is never logged. */
  async exportAllForAdmin(_actor?: {
    adminId?: string;
    adminEmail?: string;
    adminRole?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<
    { ok: true; rows: Record<string, unknown>[] } | { ok: false; message: string }
  > {
    const leads = await this.fetchActiveLeadsPaged();
    const withOtp = await this.withOtpVerified(leads);
    const withGeo = await this.enrichMissingIpLocations(withOtp);
    const withPartner = await this.enrichWithPartnerSource(withGeo);
    const withForm = await this.overlayFormRows(withPartner);

    const rows: Record<string, unknown>[] = [];
    for (const row of withForm) {
      const safe = toSafeLeadRow(row);
      safe.pan = this.plainPanForExport(row);
      rows.push(safe);
    }

    return { ok: true, rows };
  }

  /** Full PAN for export. Draft / masked-only rows stay blank. */
  private plainPanForExport(row: Record<string, unknown>): string {
    if (isDraftLead(row)) return '';
    const encrypted = row.pan_encrypted != null ? String(row.pan_encrypted).trim() : '';
    if (encrypted) {
      try {
        return decryptPan(encrypted);
      } catch {
        return '';
      }
    }
    const legacy = normalizePan(String(row.pan ?? ''));
    if (isValidPanFormat(legacy) && legacy !== LEAD_DRAFT_PAN) {
      return legacy;
    }
    return '';
  }

  /** Attach partner name / Direct for admin CRM view. */
  private async enrichWithPartnerSource(
    rows: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    const agentIds = [
      ...new Set(
        rows
          .map((r) => String(r.agent_id ?? '').trim())
          .filter(Boolean),
      ),
    ];
    const nameById = new Map<string, string>();
    if (agentIds.length > 0) {
      const { data, error } = await this.supabase
        .from('users')
        .select('id, user_name')
        .in('id', agentIds);
      if (error) {
        if (process.env.NODE_ENV !== 'production') {
          console.error('LeadsService.enrichWithPartnerSource', error.message);
        }
      } else {
        for (const u of data ?? []) {
          const id = String((u as { id?: unknown }).id ?? '').trim();
          const name = String((u as { user_name?: unknown }).user_name ?? '').trim();
          if (id) nameById.set(id, name || 'Partner');
        }
      }
    }

    return rows.map((row) => {
      const agentId = String(row.agent_id ?? '').trim();
      const applySource = String(row.apply_source ?? '').trim().toLowerCase();
      const applyRef = String(row.apply_ref ?? '').trim().toUpperCase();
      if (!agentId && (applySource === 'admin_share' || applyRef === 'AZADMIN')) {
        return {
          ...row,
          lead_source: 'Admin share',
          partner_name: 'Apni Zaroorat Admin',
        };
      }
      if (!agentId) {
        return {
          ...row,
          lead_source: 'Direct',
          partner_name: null,
        };
      }
      const partnerName = nameById.get(agentId) || 'Partner';
      return {
        ...row,
        lead_source: `Partner: ${partnerName}`,
        partner_name: partnerName,
      };
    });
  }

  async getByAgentId(agentId: string): Promise<Record<string, unknown>[]> {
    const id = agentId.trim();
    if (!id) return [];
    const leads = await this.fetchActiveLeadsPaged({ agentId: id });
    return this.presentLeadList(leads, { partnerSource: false });
  }

  /** Stream a panel-apply document for admin/partner (partner only for own leads). */
  async getLeadDocumentFile(opts: {
    leadId: string;
    field: string;
    index: number;
    actor: { sub: string; role: string };
  }): Promise<
    | { ok: true; body: Buffer; contentType: string; filename: string }
    | { ok: false; status: 403 | 404; message: string }
  > {
    const leadId = opts.leadId.trim();
    if (!leadId) return { ok: false, status: 404, message: 'Lead not found' };

    const { data: lead, error: leadError } = await this.leads
      .select('id, agent_id, is_active')
      .eq('id', leadId)
      .maybeSingle();
    if (leadError || !lead || lead.is_active === false) {
      return { ok: false, status: 404, message: 'Lead not found' };
    }

    const role = String(opts.actor.role ?? '').toLowerCase();
    if (role === 'agent') {
      if (String(lead.agent_id ?? '').trim() !== opts.actor.sub.trim()) {
        return { ok: false, status: 403, message: 'Not allowed' };
      }
    } else if (role !== 'admin' && role !== 'staff') {
      return { ok: false, status: 403, message: 'Not allowed' };
    }

    const { data: detail, error: detailError } = await this.supabase
      .from(TABLE_LEAD_DETAILS)
      .select('file_data')
      .eq('lead_id', leadId)
      .maybeSingle();
    if (detailError) {
      console.error('LeadsService.getLeadDocumentFile', detailError.message);
      return { ok: false, status: 404, message: 'Document not found' };
    }

    const entry = resolvePanelApplyFileEntry(detail?.file_data, opts.field, opts.index);
    if (!entry) return { ok: false, status: 404, message: 'Document not found' };

    const file = await r2GetObject(entry.key);
    if (!file.ok) return { ok: false, status: 404, message: 'Document not found' };

    return {
      ok: true,
      body: file.body,
      contentType: entry.contentType || file.contentType,
      filename: entry.name,
    };
  }

  /** Upload/replace panel-apply docs; merge into existing file_data (do not wipe other fields). */
  async replaceLeadDocuments(opts: {
    leadId: string;
    files: PanelApplyUpload[];
    body: Record<string, unknown>;
    actor: PanelApplyActor;
  }): Promise<
    | { ok: true; documents: PanelApplyDocumentMeta[] }
    | { ok: false; status: 400 | 403 | 404; message: string }
  > {
    const leadId = opts.leadId.trim();
    if (!leadId) return { ok: false, status: 404, message: 'Lead not found' };

    const { data: lead, error: leadError } = await this.leads
      .select('id, agent_id, is_active')
      .eq('id', leadId)
      .maybeSingle();
    if (leadError || !lead || lead.is_active === false) {
      return { ok: false, status: 404, message: 'Lead not found' };
    }

    const role = String(opts.actor.role ?? '').toLowerCase();
    if (role === 'agent') {
      if (String(lead.agent_id ?? '').trim() !== opts.actor.userId.trim()) {
        return { ok: false, status: 403, message: 'Not allowed' };
      }
    } else if (role !== 'admin' && role !== 'staff') {
      return { ok: false, status: 403, message: 'Not allowed' };
    }

    const removedDocuments = parseRemovedPanelApplyDocuments(opts.body);
    if (!opts.files.length && !removedDocuments.length) {
      return { ok: false, status: 400, message: 'Select at least one document to upload.' };
    }

    let uploadedFileData: Record<string, unknown> = {};
    if (opts.files.length) {
      const uploaded = await uploadPanelApplyFiles({
        leadId,
        files: opts.files,
        passwords: parsePanelApplyPasswords(opts.body),
        filePasswords: parseOtherDocFilePasswords(opts.body),
        actor: opts.actor,
      });
      if (!uploaded.ok) return { ok: false, status: 400, message: uploaded.error };
      uploadedFileData = uploaded.fileData;
    } else {
      uploadedFileData = {
        files: {},
        passwords: {},
        uploadedBy: {
          userId: opts.actor.userId,
          role: opts.actor.role,
          email: opts.actor.email ?? '',
          at: new Date().toISOString(),
        },
      };
    }

    const { data: detail, error: detailError } = await this.supabase
      .from(TABLE_LEAD_DETAILS)
      .select('file_data')
      .eq('lead_id', leadId)
      .maybeSingle();
    if (detailError) {
      console.error('LeadsService.replaceLeadDocuments read', detailError.message);
      return { ok: false, status: 400, message: 'Could not update documents.' };
    }

    const merged = mergePanelApplyFileData(
      detail?.file_data,
      uploadedFileData,
      String(opts.body.combinedDocuments ?? '') === '1',
      removedDocuments,
    );
    if (!(await this.saveFileData(leadId, merged, opts.actor.userId))) {
      for (const key of removedPanelApplyStorageKeys(uploadedFileData, detail?.file_data)) {
        if (!key.startsWith(`leads/${leadId}/`) || key.includes('..')) continue;
        await r2DeleteObject(key);
      }
      return { ok: false, status: 400, message: 'Documents uploaded, but metadata could not be stored.' };
    }

    for (const key of removedPanelApplyStorageKeys(detail?.file_data, merged)) {
      if (!key.startsWith(`leads/${leadId}/`) || key.includes('..')) continue;
      const removed = await r2DeleteObject(key);
      if (!removed.ok) {
        console.error('LeadsService.replaceLeadDocuments storage cleanup', removed.error);
      }
    }

    return { ok: true, documents: presentPanelApplyDocuments(merged) };
  }

  /**
   * Resolve geo for rows that have IP but no stored location (legacy rows).
   * Caps unique lookups so the admin list stays responsive.
   */
  private async enrichMissingIpLocations(
    rows: Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    const need = new Map<string, string[]>();
    for (const row of rows) {
      const ip = String(row.ip ?? '').trim();
      const loc = String(row.ip_location ?? '').trim();
      if (!ip || loc) continue;
      const ids = need.get(ip) ?? [];
      if (row.id != null) ids.push(String(row.id));
      need.set(ip, ids);
    }
    if (need.size === 0) return rows;

    const ips = [...need.keys()].slice(0, 25);
    const byIp = await resolveIpLocationsBatch(ips, 4);
    const updates: Array<{ id: string; location: string }> = [];

    const out = rows.map((row) => {
      const ip = String(row.ip ?? '').trim();
      if (!ip || String(row.ip_location ?? '').trim()) return row;
      const location = byIp.get(ip);
      if (!location) return row;
      if (row.id != null) updates.push({ id: String(row.id), location });
      return { ...row, ip_location: location };
    });

    void Promise.all(
      updates.slice(0, 25).map(({ id, location }) =>
        this.leads.update({ ip_location: location }).eq('id', id).then(() => undefined),
      ),
    ).catch((err) => {
      console.error('enrichMissingIpLocations persist', err);
    });

    return out;
  }

  async updateById(
    id: string,
    dto: UpdateLeadDto,
    actor?: LeadMutationActor | null,
  ): Promise<Record<string, unknown> | null> {
    const existing = await this.getById(id);
    if (!existing) return null;

    const actorRole = String(actor?.role ?? '').toLowerCase();
    if (actorRole === 'agent') {
      if (String(existing.agent_id ?? '').trim() !== String(actor?.sub ?? '').trim()) {
        throw new ForbiddenException('Not allowed');
      }
    }

    const payload: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (dto.fullName != null) payload.full_name = dto.fullName.trim();
    if (dto.email !== undefined) payload.email = dto.email?.trim() || null;
    if (dto.mobileNumber != null) {
      payload.mobile_number = dto.mobileNumber.trim();
    }
    if (dto.pincode !== undefined) payload.pincode = dto.pincode?.trim() || null;
    if (dto.clientIp !== undefined) {
      const trimmed = dto.clientIp?.trim() || null;
      if (!trimmed) {
        payload.ip = null;
        payload.ip_location = null;
      } else {
        Object.assign(payload, this.ipFields(trimmed));
      }
    }
    if (dto.requiredAmount !== undefined) payload.required_amount = dto.requiredAmount ?? null;
    if (dto.category != null) payload.category = dto.category;
    if (dto.status != null) payload.status = dto.status;
    if (dto.notes !== undefined) payload.notes = dto.notes?.trim() || null;
    if (dto.loanType !== undefined) payload.loanType = dto.loanType;
    if (dto.bank !== undefined) payload.bank = dto.bank;
    if (dto.balance !== undefined) payload.balance = dto.balance;
    if (dto.rate !== undefined) payload.rate = dto.rate;
    if (dto.topup !== undefined) payload.topup = dto.topup;
    if (dto.emiDuration !== undefined) payload.emiDuration = dto.emiDuration;
    if (dto.emiTrack !== undefined) payload.emiTrack = dto.emiTrack;
    if (dto.employment !== undefined) payload.employment = dto.employment;
    if (dto.income !== undefined) payload.income = dto.income;
    if (dto.leadQuality !== undefined) payload.leadQuality = dto.leadQuality;
    if (dto.loanAmt !== undefined) payload.loan_amt = dto.loanAmt ?? null;
    if (dto.insType !== undefined) payload.ins_type = dto.insType ?? null;
    if (dto.netMonthlyIncome !== undefined) {
      payload.net_monthly_income = dto.netMonthlyIncome ?? null;
    }
    if (dto.employmentType !== undefined) {
      payload.employment_type = storedEmploymentType(dto.employmentType);
    }
    if (dto.cibilBand !== undefined) payload.cibil_band = storedCibilBand(dto.cibilBand);
    if (dto.creditCardKind !== undefined || dto.fdAmount !== undefined) {
      Object.assign(
        payload,
        creditCardLeadColumns({
          creditCardKind:
            dto.creditCardKind !== undefined
              ? dto.creditCardKind
              : String(existing.credit_card_kind ?? ''),
          fdAmount: dto.fdAmount !== undefined ? dto.fdAmount : Number(existing.fd_amount),
          cibilBand:
            dto.cibilBand !== undefined ? dto.cibilBand : String(existing.cibil_band ?? ''),
        }),
      );
    }
    if (dto.carDetails !== undefined) payload.car_details = dto.carDetails?.trim() || null;
    if (dto.vehicleRc !== undefined) {
      const rc = String(dto.vehicleRc ?? '')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
      payload.vehicle_rc = rc || null;
    }
    if (dto.existingCarLoan !== undefined) payload.existing_car_loan = dto.existingCarLoan === true;
    if (dto.vehicleCategory !== undefined) {
      payload.vehicle_category = dto.vehicleCategory
        ? String(dto.vehicleCategory).trim().toLowerCase()
        : null;
    }
    if (dto.hasExistingEmi !== undefined) payload.has_existing_emi = dto.hasExistingEmi === true;
    if (dto.totalMonthlyEmi !== undefined || dto.hasExistingEmi === false) {
      payload.total_monthly_emi =
        dto.hasExistingEmi === false ? 0 : dto.totalMonthlyEmi ?? null;
    }
    const profileCategory = String(payload.category ?? existing.category ?? '');
    const editingLoanProfile =
      dto.category != null ||
      dto.vehicleCategory !== undefined ||
      dto.employmentType !== undefined ||
      dto.netMonthlyIncome !== undefined ||
      dto.cibilBand !== undefined ||
      dto.loanAmt !== undefined ||
      dto.requiredAmount !== undefined ||
      dto.hasExistingEmi !== undefined ||
      dto.totalMonthlyEmi !== undefined;
    // The leads-table status dropdown sends only status. Do not re-check the loan form.
    if (isVehicleLoanCategory(profileCategory) && editingLoanProfile) {
      const slug = await this.servicesService.resolveVehicleCategory(
        dto.vehicleCategory !== undefined
          ? dto.vehicleCategory
          : String(existing.vehicle_category ?? ''),
      );
      if (!slug) throw new LeadRuleError('Select vehicle category.');
      payload.vehicle_category = slug;
      if (dto.employmentType !== undefined) {
        const employment = storedEmploymentType(dto.employmentType);
        if (!employment) throw new LeadRuleError('Select salaried or self employee / business.');
        payload.employment_type = employment;
      }
      payload.has_existing_emi = false;
      payload.total_monthly_emi = 0;
      const incomeErr = personalLoanEmploymentError({
        category: profileCategory,
        netMonthlyIncome: Number(payload.net_monthly_income ?? existing.net_monthly_income),
        employmentType: String(payload.employment_type ?? existing.employment_type ?? ''),
      });
      if (incomeErr) throw new LeadRuleError(incomeErr);
      const blocked = loanNotEligibleMessage({
        category: profileCategory,
        netMonthlyIncome: Number(payload.net_monthly_income ?? existing.net_monthly_income),
        employmentType: String(payload.employment_type ?? existing.employment_type ?? ''),
        cibilBand: String(payload.cibil_band ?? existing.cibil_band ?? ''),
        hasExistingEmi: false,
        totalMonthlyEmi: 0,
      });
      if (blocked) throw new LeadRuleError(blocked, 'LOAN_NOT_ELIGIBLE');
    } else if (dto.category != null) {
      payload.vehicle_category = null;
    }
    const hasPartner = Boolean(String(payload.agent_id ?? existing.agent_id ?? '').trim());
    const approved = isApprovedLeadStatus(payload.status ?? existing.status);
    if (!hasPartner) {
      payload.commission_type = null;
      payload.commission_value = null;
    } else if (dto.commissionType !== undefined || dto.commissionValue !== undefined) {
      if (!approved) {
        payload.commission_type = null;
        payload.commission_value = null;
      } else {
        const category = normalizeStoredCategory(
          String(payload.category ?? existing.category ?? ''),
        );
        const loanAmount =
          category === 'insurance'
            ? 0
            : leadLoanAmount({
                required_amount: payload.required_amount ?? existing.required_amount,
                loan_amt: payload.loan_amt ?? existing.loan_amt,
              });
        const commissionError = commissionInputError({
          category,
          loanAmount,
          type: dto.commissionType,
          value: dto.commissionValue,
        });
        if (commissionError) throw new LeadRuleError(commissionError, 'COMMISSION_INVALID');
        payload.commission_type = dto.commissionType;
        payload.commission_value = dto.commissionValue ?? null;
      }
    }
    if (dto.agentId) payload.agent_id = dto.agentId.trim();
    if (dto.otpVerified === true) payload.otp_verified = true;
    if (dto.consentAccepted === true) payload.consent_accepted = true;

    const setFormStr = (key: string, value: string | null | undefined) => {
      if (value === undefined) return;
      const trimmed = value == null ? '' : String(value).trim();
      payload[key] = trimmed || null;
    };
    setFormStr('dob', dto.dob);
    setFormStr('home_address', dto.homeAddress);
    setFormStr('city', dto.city);
    setFormStr('state', dto.state);
    setFormStr('house_type', dto.houseType);
    setFormStr('company_name', dto.companyName);
    setFormStr('company_address', dto.companyAddress);
    setFormStr('work_city', dto.workCity);
    setFormStr('work_pincode', dto.workPincode);
    setFormStr('work_state', dto.workState);
    setFormStr('business_registration', dto.businessRegistration);
    setFormStr('yearly_turnover', dto.yearlyTurnover);
    setFormStr('business_vintage', dto.businessVintage);
    setFormStr('business_type', dto.businessType);
    setFormStr('business_place', dto.businessPlace);
    setFormStr('loan_purpose', dto.loanPurpose);
    setFormStr('transfer_mode', dto.transferMode);
    setFormStr('car_ownership', dto.carOwnership);
    setFormStr('car_year', dto.carYear);
    setFormStr('pending_car_loan', dto.pendingCarLoan);
    setFormStr('property_pincode', dto.propertyPincode);
    setFormStr('other_bank', dto.otherBank);

    const nextStatus = String(payload.status ?? existing.status ?? '').trim();
    const nextAgent = String(payload.agent_id ?? existing.agent_id ?? '').trim();
    const nextCategory = normalizeStoredCategory(
      String(payload.category ?? existing.category ?? ''),
    );
    if (nextCategory === 'personal_loan') {
      const amounts = resolvePersonalLoanAmounts({
        requiredAmount:
          payload.required_amount !== undefined
            ? (payload.required_amount as number | null)
            : Number(existing.required_amount) || null,
        loanAmt:
          payload.loan_amt !== undefined
            ? (payload.loan_amt as string | null)
            : String(existing.loan_amt ?? '') || null,
      });
      if (amounts.requiredAmount != null) {
        payload.required_amount = amounts.requiredAmount;
      }
    }

    const moneyChange = isCommissionAffectingChange(
      { status: existing.status, agent_id: existing.agent_id },
      { status: nextStatus, agent_id: nextAgent },
    );
    if (
      requiresAdminCommissionGate(
        {
          status: existing.status,
          agent_id: existing.agent_id,
          required_amount: existing.required_amount,
          loan_amt: existing.loan_amt,
          category: existing.category,
        },
        {
          status: nextStatus,
          agent_id: nextAgent,
          required_amount: payload.required_amount ?? existing.required_amount,
          loan_amt: payload.loan_amt ?? existing.loan_amt,
          category: nextCategory,
        },
      ) &&
      !this.isAdminActor(actor)
    ) {
      throw new LeadRuleError(MSG_APPROVE_ADMIN_ONLY, CODE_APPROVE_ADMIN_ONLY);
    }
    if (
      moneyChange &&
      isApprovedLeadStatus(nextStatus) &&
      !isApprovedLeadStatus(existing.status) &&
      nextCategory === 'personal_loan' &&
      leadLoanAmount({
        required_amount: payload.required_amount ?? existing.required_amount,
        loan_amt: payload.loan_amt ?? existing.loan_amt,
      }) <= 0
    ) {
      throw new LeadRuleError(MSG_LOAN_AMOUNT_REQUIRED, CODE_LOAN_AMOUNT_REQUIRED);
    }

    if (dto.pan != null && String(dto.pan).trim() !== '') {
      // Masked value means "leave PAN unchanged" (admin edit form).
      if (!isMaskedPan(String(dto.pan))) {
        const panUpper = normalizePan(dto.pan);
        if (!isValidPanFormat(panUpper)) return null;
        const category = normalizeStoredCategory(
          dto.category ??
            (payload.category as string | undefined) ??
            String(existing['category'] ?? ''),
        );
        const ins = normalizeStoredInsType(
          category,
          dto.insType ??
            (payload.ins_type as string | undefined) ??
            String(existing['ins_type'] ?? ''),
        );
        const other = await this.findBlockingSameCategoryLead(
          String(existing['mobile_number'] ?? ''),
          category,
          ins,
          id,
        );
        if (other && String(other.id) !== id) {
          return null;
        }
        try {
          Object.assign(payload, panStorageFields(panUpper));
        } catch {
          return null;
        }
      }
    }

    if (Object.keys(payload).length === 1) return null;

    const { data, errorMessage } = await this.updateLeadRow(
      id,
      payload,
      'LeadsService.updateById',
    );
    if (!data) {
      console.error('LeadsService.updateById failed:', errorMessage);
      if (leadWriteErrorCode(errorMessage)) {
        throw new LeadRuleError(
          mapLeadWriteError(errorMessage),
          leadWriteErrorCode(errorMessage),
        );
      }
      return null;
    }

    if (dto.clientIp) {
      this.scheduleIpLocationFill(id, dto.clientIp);
    }

    const fromStatus = String(existing.status ?? '').trim();
    const toStatus = String((data as Record<string, unknown>).status ?? nextStatus).trim();

    try {
      await this.syncWalletsForLeadChange(existing, data as Record<string, unknown>);
    } catch (err) {
      this.logger.error(
        `Wallet sync failed lead=${id} agent=${nextAgent} actor=${actor?.email ?? actor?.sub ?? 'unknown'}`,
        err instanceof Error ? err.stack : undefined,
      );
      if (moneyChange && fromStatus !== toStatus) {
        const reverted = await this.updateLeadRow(
          id,
          { status: fromStatus, updated_at: new Date().toISOString() },
          'LeadsService.updateById.revertWallet',
        );
        if (reverted.data) {
          try {
            await this.syncWalletsForLeadChange(
              data as Record<string, unknown>,
              reverted.data,
            );
          } catch (revertErr) {
            this.logger.error(
              `Wallet revert reconcile failed lead=${id}`,
              revertErr instanceof Error ? revertErr.stack : undefined,
            );
            throw new WalletSyncError(MSG_WALLET_SYNC_FAILED_STATUS_SAVED, true);
          }
          throw new WalletSyncError(
            err instanceof WalletSyncError ? err.message : MSG_WALLET_SYNC_FAILED,
            false,
          );
        }
      }
      throw new WalletSyncError(MSG_WALLET_SYNC_FAILED_STATUS_SAVED, true);
    }

    const from = fromStatus.trim().toLowerCase();
    const to = toStatus.trim().toLowerCase();
    const mobile = String((data as Record<string, unknown>).mobile_number ?? existing.mobile_number ?? '');
    const fullName = String((data as Record<string, unknown>).full_name ?? existing.full_name ?? '');
    if (to === 'in_process' && from !== 'in_process') {
      this.whatsapp.notifyUnderReview(mobile, fullName);
    }
    if (to === 'rejected' && from !== 'rejected') {
      this.whatsapp.notifyRejected(mobile, fullName);
    }

    return this.safeLead(data);
  }

  /** Decrypt PAN for authorized admin reveal. Never logs the plaintext value. */
  async revealPan(
    id: string,
    _actor?: {
      adminId?: string;
      adminEmail?: string;
      adminRole?: string;
      ipAddress?: string;
      userAgent?: string;
      reason?: string;
    },
  ): Promise<{ ok: true; pan: string; masked: string } | { ok: false; message: string }> {
    const row = await this.getById(id);
    if (!row) return { ok: false, message: 'Lead not found' };
    if (isDraftLead(row)) {
      return { ok: false, message: 'PAN not available for incomplete applications' };
    }

    const encrypted = row.pan_encrypted != null ? String(row.pan_encrypted) : '';
    let plain: string | null = null;

    if (encrypted) {
      try {
        plain = decryptPan(encrypted);
      } catch {
        return { ok: false, message: 'Unable to decrypt PAN' };
      }
    } else {
      // Legacy plaintext migration path — encrypt in place after reveal.
      const legacy = normalizePan(String(row.pan ?? ''));
      if (!isValidPanFormat(legacy) || legacy === LEAD_DRAFT_PAN) {
        return { ok: false, message: 'PAN not available' };
      }
      plain = legacy;
      try {
        const fields = panStorageFields(legacy);
        await this.leads.update(fields).eq('id', id).eq('is_active', true);
      } catch {
        // still allow reveal of legacy value
      }
    }

    return { ok: true, pan: plain, masked: maskPan(plain) };
  }

  /** Update shared applicant details on every active lead for a mobile. */
  async updateProfileByMobile(
    mobileNumber: string,
    dto: { fullName?: string; email?: string | null },
  ): Promise<boolean> {
    const payload: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (dto.fullName != null) payload.full_name = dto.fullName.trim();
    if (dto.email !== undefined) payload.email = dto.email?.trim() || null;
    if (Object.keys(payload).length === 1) return false;

    const { error } = await this.leads
      .update(payload)
      .eq('mobile_number', mobileNumber.trim())
      .eq('is_active', true);

    if (error) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('LeadsService.updateProfileByMobile', error.message);
      }
      return false;
    }

    return true;
  }

  async deleteById(id: string): Promise<boolean> {
    const existing = await this.getById(id);
    if (!existing) return false;
    const leadId = id.trim();
    const mobile = String(existing.mobile_number ?? '').trim();

    if (!(await this.deleteLeadStorageFiles(leadId))) return false;
    const detailsDeleted = await this.deleteLeadDetails(leadId);
    if (!detailsDeleted) return false;

    const { data, error } = await this.leads.delete().eq('id', leadId).select('id');

    if (error) {
      console.error('LeadsService.deleteById', error.message);
      return false;
    }

    const ok = Array.isArray(data) && data.length > 0;
    if (!ok) return false;

    await this.purgeClientSideData(mobile);

    if (isApprovedLeadStatus(existing.status)) {
      try {
        await this.reconcileAgentWallet(existing.agent_id);
      } catch (err) {
        this.logger.error(
          `Wallet sync failed after deleting approved lead=${id}`,
          err instanceof Error ? err.stack : undefined,
        );
        throw new WalletSyncError(MSG_WALLET_SYNC_FAILED_STATUS_SAVED, true);
      }
    }
    return true;
  }

  /** Remove panel-apply documents from R2 before lead_details is dropped. */
  private async deleteLeadStorageFiles(leadId: string): Promise<boolean> {
    const id = leadId.trim();
    if (!id) return true;
    let ok = true;

    const prefixResult = await r2DeletePrefix(`leads/${id}/`);
    if (!prefixResult.ok) {
      ok = false;
      console.error('LeadsService.deleteLeadStorageFiles prefix', prefixResult.error);
    }

    const { data, error } = await this.supabase
      .from(TABLE_LEAD_DETAILS)
      .select('file_data')
      .eq('lead_id', id)
      .maybeSingle();
    if (error) {
      console.error('LeadsService.deleteLeadStorageFiles lookup', error.message);
      return false;
    }

    const fileData = data?.file_data;
    if (!fileData || typeof fileData !== 'object' || Array.isArray(fileData)) return ok;
    const files = (fileData as { files?: unknown }).files;
    if (!files || typeof files !== 'object' || Array.isArray(files)) return ok;

    for (const list of Object.values(files as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const key = String((item as { key?: unknown }).key ?? '').trim();
        if (!key.startsWith(`leads/${id}/`)) continue;
        const removed = await r2DeleteObject(key);
        if (!removed.ok) {
          ok = false;
          console.error('LeadsService.deleteLeadStorageFiles object', removed.error);
        }
      }
    }
    return ok;
  }

  private async deleteLeadDetails(leadId: string): Promise<boolean> {
    const { error } = await this.supabase.from(TABLE_LEAD_DETAILS).delete().eq('lead_id', leadId);
    if (error) {
      console.error('LeadsService.deleteLeadDetails', error.message);
      return false;
    }
    return true;
  }

  /**
   * After a lead row is gone: clear OTP sessions for that mobile.
   * Never deletes wp_enquiries — that is WhatsApp inbox delete only.
   */
  private async purgeClientSideData(mobile: string): Promise<void> {
    if (!/^[6-9]\d{9}$/.test(mobile)) return;
    await this.otpService.deleteSessionsForMobile(mobile);
  }
}
