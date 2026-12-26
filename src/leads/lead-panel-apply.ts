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
  password?: string;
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
  const channel = String(body.apply_channel ?? '').trim().toLowerCase();
  const refCode = String(body.referralCode ?? '').trim().toUpperCase();
  // Preserve admin share tagging when AZADMIN is used on the public partner-web channel.
  const applySource =
    refCode === 'AZADMIN'
      ? 'admin_share'
      : channel === 'partner_web'
        ? 'partner_web_apply'
        : 'panel_apply';
  const out: Record<string, unknown> = { apply_source: applySource };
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

export type RemovedPanelApplyDocument = { field: PanelApplyFileField; index: number };

/** Existing documents the editor marked for removal, identified by field and original index. */
export function parseRemovedPanelApplyDocuments(body: Record<string, unknown>): RemovedPanelApplyDocument[] {
  const raw = body.removedDocuments;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RemovedPanelApplyDocument[] = [];
    for (const item of parsed.slice(0, PANEL_APPLY_MAX_FILES * PANEL_APPLY_FILE_FIELDS.length)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const field = String((item as { field?: unknown }).field ?? '').trim();
      const index = Number((item as { index?: unknown }).index);
      if (!isPanelApplyFileField(field) || !Number.isInteger(index) || index < 0) continue;
      if (!out.some((entry) => entry.field === field && entry.index === index)) out.push({ field, index });
    }
    return out;
  } catch {
    return [];
  }
}

function storedFileKeys(fileData: unknown): string[] {
  if (!fileData || typeof fileData !== 'object' || Array.isArray(fileData)) return [];
  const files = (fileData as { files?: unknown }).files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return [];
  const keys: string[] = [];
  for (const list of Object.values(files as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const key = String((item as { key?: unknown }).key ?? '').trim();
      if (key) keys.push(key);
    }
  }
  return keys;
}

/** Storage keys that were referenced before an update and are no longer referenced afterwards. */
export function removedPanelApplyStorageKeys(before: unknown, after: unknown): string[] {
  const kept = new Set(storedFileKeys(after));
  return [...new Set(storedFileKeys(before))].filter((key) => !kept.has(key));
}

/** Passwords aligned by position with the files uploaded under otherDoc. */
export function parseOtherDocFilePasswords(body: Record<string, unknown>): string[] {
  const raw = body.otherDocFilePasswords;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, PANEL_APPLY_MAX_FILES).map((value) => String(value ?? '').trim().slice(0, 120));
  } catch {
    return [];
  }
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

/** Parallel R2 puts — higher = faster panel apply for multi-doc packs. */
const R2_UPLOAD_CONCURRENCY = 10;

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, Math.max(items.length, 1)) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

export const PANEL_APPLY_FILE_LABELS: Record<PanelApplyFileField, string> = {
  panDoc: 'PAN card',
  aadhaarDoc: 'Aadhaar card',
  photoDoc: 'Photo',
  salarySlips: 'Salary slips (3 month)',
  itrs: 'ITR (3 month)',
  gstCert: 'GST/MSME certificate',
  propertyPaper: 'Property paper',
  vehicleRc: 'Vehicle RC',
  bankStatement: 'Bank statement',
  otherDoc: 'Other document',
  previousInsurance: 'Previous insurance',
};

export type PanelApplyDocumentMeta = {
  field: PanelApplyFileField;
  index: number;
  label: string;
  name: string;
  size: number;
  contentType: string;
};

/** Safe document list for CRM view (no R2 keys, no passwords). */
export function presentPanelApplyDocuments(fileData: unknown): PanelApplyDocumentMeta[] {
  if (!fileData || typeof fileData !== 'object' || Array.isArray(fileData)) return [];
  const files = (fileData as { files?: unknown }).files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return [];
  const out: PanelApplyDocumentMeta[] = [];
  for (const field of PANEL_APPLY_FILE_FIELDS) {
    const list = (files as Record<string, unknown>)[field];
    if (!Array.isArray(list)) continue;
    list.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const entry = raw as Partial<PanelApplyFileEntry>;
      const name = String(entry.name ?? '').trim();
      if (!name) return;
      out.push({
        field,
        index,
        label: field === 'otherDoc' ? 'Document' : PANEL_APPLY_FILE_LABELS[field],
        name,
        size: Number(entry.size) || 0,
        contentType: String(entry.contentType ?? 'application/octet-stream'),
      });
    });
  }
  return out;
}

export function resolvePanelApplyFileEntry(
  fileData: unknown,
  field: string,
  index: number,
): PanelApplyFileEntry | null {
  if (!isPanelApplyFileField(field)) return null;
  if (!Number.isInteger(index) || index < 0) return null;
  if (!fileData || typeof fileData !== 'object' || Array.isArray(fileData)) return null;
  const files = (fileData as { files?: unknown }).files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
  const list = (files as Record<string, unknown>)[field];
  if (!Array.isArray(list) || index >= list.length) return null;
  const raw = list[index];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entry = raw as Partial<PanelApplyFileEntry>;
  const key = String(entry.key ?? '').trim();
  if (!key || key.includes('..') || !key.startsWith('leads/')) return null;
  return {
    key,
    name: String(entry.name ?? 'file').slice(0, 120) || 'file',
    size: Number(entry.size) || 0,
    contentType: String(entry.contentType ?? 'application/octet-stream'),
    uploadedAt: String(entry.uploadedAt ?? ''),
  };
}

export async function uploadPanelApplyFiles(opts: {
  leadId: string;
  files: PanelApplyUpload[];
  passwords: Record<string, string>;
  filePasswords?: string[];
  actor: PanelApplyActor;
}): Promise<
  | { ok: true; fileData: Record<string, unknown> }
  | { ok: false; error: string }
> {
  const now = new Date().toISOString();
  const prepared: Array<{
    field: PanelApplyFileField;
    buffer: Buffer;
    originalname: string;
    size: number;
    ext: string;
    index: number;
    password?: string;
  }> = [];
  const perFieldCount = new Map<string, number>();
  let otherDocPosition = 0;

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
    const index = (perFieldCount.get(file.field) ?? 0) + 1;
    perFieldCount.set(file.field, index);
    let password: string | undefined;
    if (file.field === 'otherDoc') {
      const value = String(opts.filePasswords?.[otherDocPosition] ?? '').trim();
      otherDocPosition += 1;
      if (value) password = value.slice(0, 120);
    }
    prepared.push({
      field: file.field,
      buffer: file.buffer,
      originalname: file.originalname,
      size: file.size,
      ext,
      index,
      password,
    });
  }

  const stamp = Date.now();
  const uploaded = await mapPool(prepared, R2_UPLOAD_CONCURRENCY, async (file) => {
    const key = `leads/${opts.leadId}/${file.field}-${file.index}-${stamp}.${file.ext}`;
    const result = await r2PutObject({
      key,
      body: file.buffer,
      contentType: contentTypeForExt(file.ext),
    });
    if (!result.ok) return { ok: false as const, error: result.error };
    return {
      ok: true as const,
      field: file.field,
      entry: {
        key,
        name: safeFileName(file.originalname),
        size: file.size,
        contentType: contentTypeForExt(file.ext),
        uploadedAt: now,
        ...(file.password ? { password: file.password } : {}),
      } satisfies PanelApplyFileEntry,
    };
  });

  const filesMap: Record<string, PanelApplyFileEntry[]> = {};
  for (const item of uploaded) {
    if (!item.ok) return { ok: false, error: item.error };
    const list = filesMap[item.field] ?? [];
    list.push(item.entry);
    filesMap[item.field] = list;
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

/**
 * Merge newly uploaded field packs into existing file_data.
 * Replaces only the fields present in `uploaded.files`; other fields stay intact.
 */
export function mergePanelApplyFileData(
  existing: unknown,
  uploaded: Record<string, unknown>,
  appendOtherDoc = false,
  removed: RemovedPanelApplyDocument[] = [],
): Record<string, unknown> {
  const prev =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const prevFiles =
    prev.files && typeof prev.files === 'object' && !Array.isArray(prev.files)
      ? { ...(prev.files as Record<string, PanelApplyFileEntry[]>) }
      : {};
  const uploadedFiles =
    uploaded.files && typeof uploaded.files === 'object' && !Array.isArray(uploaded.files)
      ? (uploaded.files as Record<string, PanelApplyFileEntry[]>)
      : {};
  const nextFiles: Record<string, PanelApplyFileEntry[]> = { ...prevFiles };
  for (const field of PANEL_APPLY_FILE_FIELDS) {
    const indexes = new Set(removed.filter((item) => item.field === field).map((item) => item.index));
    const list = nextFiles[field];
    if (!indexes.size || !Array.isArray(list)) continue;
    const remaining = list.filter((_, index) => !indexes.has(index));
    if (remaining.length) nextFiles[field] = remaining;
    else delete nextFiles[field];
  }
  for (const [field, list] of Object.entries(uploadedFiles)) {
    if (Array.isArray(list) && list.length) {
      if (appendOtherDoc && field === 'otherDoc') {
        nextFiles[field] = [...(Array.isArray(nextFiles.otherDoc) ? nextFiles.otherDoc : []), ...list];
      } else {
        nextFiles[field] = list;
      }
    }
  }

  const prevPasswords =
    prev.passwords && typeof prev.passwords === 'object' && !Array.isArray(prev.passwords)
      ? { ...(prev.passwords as Record<string, string>) }
      : {};
  const uploadedPasswords =
    uploaded.passwords && typeof uploaded.passwords === 'object' && !Array.isArray(uploaded.passwords)
      ? (uploaded.passwords as Record<string, string>)
      : {};

  return {
    ...prev,
    files: nextFiles,
    passwords: { ...prevPasswords, ...uploadedPasswords },
    uploadedBy: uploaded.uploadedBy ?? prev.uploadedBy,
  };
}
