import { r2PutObject } from '../storage/r2';

export const PANEL_APPLY_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const PANEL_APPLY_MAX_FILES = 40;

export const PANEL_APPLY_FILE_FIELDS = [
  'panDoc',
  'aadhaarDoc',
  'photoDoc',
  'salarySlips',
  'itrs',
  'gstCert',
  'propertyPaper',
  'vehicleRc',
  'bankStatement',
  'otherDoc',
  'previousInsurance',
] as const;

export type PanelApplyFileField = (typeof PANEL_APPLY_FILE_FIELDS)[number];

export type PanelApplyUpload = {
  field: PanelApplyFileField;
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
};

export type PanelApplyFileEntry = {
  key: string;
  name: string;
  size: number;
  contentType: string;
  uploadedAt: string;
};

export type PanelApplyActor = {
  userId: string;
  role: string;
  email?: string;
};

const FILE_FIELD_SET = new Set<string>(PANEL_APPLY_FILE_FIELDS);

export function isPanelApplyFileField(value: string): value is PanelApplyFileField {
  return FILE_FIELD_SET.has(value);
}

function fileExt(name: string, mime: string): string {
  const fromName = name.split('.').pop()?.toLowerCase() ?? '';
  if (fromName === 'jpg' || fromName === 'jpeg' || fromName === 'png' || fromName === 'pdf') {
    return fromName === 'jpeg' ? 'jpg' : fromName;
  }
  const type = mime.toLowerCase();
  if (type === 'image/jpeg') return 'jpg';
  if (type === 'image/png') return 'png';
  if (type === 'application/pdf') return 'pdf';
  return '';
}

function contentTypeForExt(ext: string): string {
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'png') return 'image/png';
  return 'image/jpeg';
}

function safeFileName(raw: string): string {
  return String(raw || 'file')
    .replace(/[^\w.\-()+ ]+/g, '_')
    .trim()
    .slice(0, 120) || 'file';
}

/** Extra apply answers stored in lead_details.form_data (not lead identity columns). */
export function panelApplyFormExtras(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { apply_source: 'panel_apply' };
  const copyString = (key: string, max = 500) => {
    const value = String(body[key] ?? '').trim();
    if (value) out[key] = value.slice(0, max);
  };

  for (const key of [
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
    'loanType',
    'bank',
    'balance',
    'rate',
    'topup',
    'emiDuration',
    'emiTrack',
    'employment',
    'income',
    'car_details',
    'vehicle_rc',
    'existing_car_loan',
  ]) {
    copyString(key);
  }

  return out;
}

export function parsePanelApplyPasswords(body: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of PANEL_APPLY_FILE_FIELDS) {
    const key = `${field}Password`;
    const value = String(body[key] ?? '').trim();
    if (value) out[field] = value.slice(0, 120);
  }
  return out;
}

export async function uploadPanelApplyFiles(opts: {
  leadId: string;
  files: PanelApplyUpload[];
  passwords: Record<string, string>;
  actor: PanelApplyActor;
}): Promise<
  | { ok: true; fileData: Record<string, unknown> }
  | { ok: false; error: string }
> {
  const now = new Date().toISOString();
  const filesMap: Record<string, PanelApplyFileEntry[]> = {};

  for (const file of opts.files) {
    if (!file.buffer?.length) continue;
    if (file.size > PANEL_APPLY_MAX_FILE_BYTES) {
      return { ok: false, error: `${file.field}: each file must be 10 MB or smaller.` };
    }
    const ext = fileExt(file.originalname, file.mimetype);
    if (!ext) return { ok: false, error: `${file.field}: use JPG, PNG, or PDF.` };
    if (file.field === 'photoDoc' && ext === 'pdf') {
      return { ok: false, error: 'Photo must be JPG or PNG.' };
    }
    const index = (filesMap[file.field]?.length ?? 0) + 1;
    const key = `leads/${opts.leadId}/${file.field}-${index}-${Date.now()}.${ext}`;
    const uploaded = await r2PutObject({
      key,
      body: file.buffer,
      contentType: contentTypeForExt(ext),
    });
    if (!uploaded.ok) return uploaded;
    const list = filesMap[file.field] ?? [];
    list.push({
      key,
      name: safeFileName(file.originalname),
      size: file.size,
      contentType: contentTypeForExt(ext),
      uploadedAt: now,
    });
    filesMap[file.field] = list;
  }

  return {
    ok: true,
    fileData: {
      files: filesMap,
      passwords: opts.passwords,
      uploadedBy: {
        userId: opts.actor.userId,
        role: opts.actor.role,
        email: opts.actor.email ?? '',
        at: now,
      },
    },
  };
}
