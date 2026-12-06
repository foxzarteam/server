import { isVehicleLoanCategory } from '../leads/loan-rules';

const SITE = (process.env.PUBLIC_SITE_URL ?? process.env.SITE_URL ?? 'https://apnizaroorat.com')
  .trim()
  .replace(/\/+$/, '') || 'https://apnizaroorat.com';
const LOAN_URL = `${SITE}/products/loans/`;
const INSURANCE_URL = `${SITE}/products/insurance/`;
const CREDIT_CARD_URL = `${SITE}/products/credit-card/`;
const STATUS_URL = `${SITE}/customer/login`;
const LOAN_IMAGE = `${SITE}/images/whatsapp/wa_loa.jpg`;
const INSURANCE_IMAGE = `${SITE}/images/whatsapp/wa_ins.jpg`;
/** Same JPG folder as loan/insurance WhatsApp images. */
const CREDIT_CARD_IMAGE = `${SITE}/images/whatsapp/creditcard.jpg`;
const BTN_LOAN = 'personal_loan';
const BTN_INSURANCE = 'insurance';
const BTN_CREDIT_CARD = 'credit_card';

export type ProductChoice = 'personal_loan' | 'insurance' | 'credit_card';
export type ProductImageFile = 'wa_loa.jpg' | 'wa_ins.jpg' | 'creditcard.jpg' | 'creditcard.png' | '';

function who(profileName: string): string {
  const name = profileName.trim();
  return name || 'there';
}

export function welcomeText(profileName: string): string {
  return `Hello ${who(profileName)} 🙏\nWelcome to Apni Zaroorat.\nTell us, do you need a Loan, Insurance, or Credit Card?\nTap a button below.`;
}

export function personalLoanText(profileName: string): string {
  return `Great, ${who(profileName)}! 💰\n\nThe best loan options are available for you at a very affordable EMI.\n\nApply now to check your loan eligibility 👇\n${LOAN_URL}`;
}

export function insuranceText(profileName: string): string {
  return `Great, ${who(profileName)}! 🛡️\n\nHealth, Bike, Life, and every kind of insurance option is available for you on affordable plans.\n\nApply now for the insurance that fits your needs 👇\n${INSURANCE_URL}`;
}

export function creditCardText(profileName: string): string {
  return `Great, ${who(profileName)}! 💳\n\nApply for the right credit card online — partner bank options with exciting offers.\n\nApply now 👇\n${CREDIT_CARD_URL}`;
}

export function productImageUrl(choice: ProductChoice): string {
  if (choice === 'insurance') return INSURANCE_IMAGE;
  if (choice === 'personal_loan') return LOAN_IMAGE;
  if (choice === 'credit_card') return CREDIT_CARD_IMAGE;
  return '';
}

export function productImageFilename(choice: ProductChoice): ProductImageFile {
  if (choice === 'insurance') return 'wa_ins.jpg';
  if (choice === 'personal_loan') return 'wa_loa.jpg';
  if (choice === 'credit_card') return 'creditcard.jpg';
  return '';
}

type ProductImageFields = {
  kind?: string;
  waType?: string;
  filename?: string;
  mediaId?: string;
  mediaUrl?: string;
  mime?: string;
};

export function productImageFile(message: { filename?: string; kind?: string }): ProductImageFile {
  if (
    message.filename === 'wa_ins.jpg' ||
    message.filename === 'wa_loa.jpg' ||
    message.filename === 'creditcard.jpg' ||
    message.filename === 'creditcard.png'
  ) {
    return message.filename;
  }
  if (message.kind === 'insurance') return 'wa_ins.jpg';
  if (message.kind === 'personal_loan') return 'wa_loa.jpg';
  if (message.kind === 'credit_card') return 'creditcard.jpg';
  return '';
}

export function isProductOfferKind(kind: string | undefined | null): kind is ProductChoice {
  return kind === 'personal_loan' || kind === 'insurance' || kind === 'credit_card';
}

function productChoiceFromImageFile(fileName: ProductImageFile): ProductChoice | '' {
  if (fileName === 'wa_ins.jpg') return 'insurance';
  if (fileName === 'wa_loa.jpg') return 'personal_loan';
  if (fileName === 'creditcard.jpg' || fileName === 'creditcard.png') return 'credit_card';
  return '';
}

/** Cached Meta id if we already have one. Otherwise the public image link, so the reply is not waiting on an upload. */
export function withCachedProductImage<T extends ProductImageFields>(message: T, cachedMediaId: string): T {
  if (message.mediaId) return { ...message, waType: 'image', mediaUrl: undefined };
  const fileName = productImageFile(message);
  if (!fileName) {
    if (message.waType === 'image' && message.mediaUrl) return message;
    return message.waType === 'image' ? { ...message, waType: 'text' } : message;
  }
  const mime = fileName.endsWith('.png') ? 'image/png' : 'image/jpeg';
  const base = { ...message, filename: fileName, mime, waType: 'image' as const };
  if (cachedMediaId) return { ...base, mediaId: cachedMediaId, mediaUrl: undefined };
  const choice = productChoiceFromImageFile(fileName);
  return { ...base, mediaId: undefined, mediaUrl: choice ? productImageUrl(choice) : undefined };
}

export function statusCheckText(): string {
  return [
    'Check your application status with your registered phone number. 📱✅',
    '',
    'click here 👇',
    STATUS_URL,
  ].join('\n');
}

export function welcomeInteractive(body: string) {
  return {
    type: 'interactive' as const,
    interactive: {
      type: 'button',
      body: { text: body.slice(0, 1024) },
      action: {
        buttons: [
          { type: 'reply', reply: { id: BTN_LOAN, title: 'Loan' } },
          { type: 'reply', reply: { id: BTN_INSURANCE, title: 'Insurance' } },
          { type: 'reply', reply: { id: BTN_CREDIT_CARD, title: 'Credit Card' } },
        ],
      },
    },
  };
}

export function productChoice(buttonId: string, text: string): ProductChoice | '' {
  const id = buttonId.trim().toLowerCase();
  if (id === BTN_LOAN) return 'personal_loan';
  if (id === BTN_INSURANCE) return 'insurance';
  if (id === BTN_CREDIT_CARD || id === 'credit-card') return 'credit_card';
  const t = text.trim().toLowerCase();
  if (!t) return '';
  if (/\bcredit\s*card\b|\bcc\b/.test(t) && !/\bloan\b/.test(t) && !/\binsurance\b/.test(t)) {
    return 'credit_card';
  }
  if (/\binsurance|insurence|insurnace\b/.test(t) && !/\bloan\b/.test(t)) return 'insurance';
  if (/\bpersonal loan\b/.test(t) || t === 'loan') return 'personal_loan';
  return '';
}

export function alreadyThanked(messages: { role: string; kind?: string }[]): boolean {
  return messages.some((item) => item.role === 'assistant' && item.kind === 'thanks');
}

/** Sent once for good. One failed attempt can be retried. Two failures stop, so it does not loop. */
export function templateSettled(
  messages: { role: string; kind?: string; sendError?: string }[],
  kind: string,
): boolean {
  const hits = messages.filter((item) => item.role === 'assistant' && item.kind === kind);
  if (hits.some((item) => !item.sendError)) return true;
  return hits.filter((item) => item.sendError).length >= 2;
}

export function alreadyOfferedProduct(messages: { role: string; kind?: string; sendError?: string }[]): boolean {
  return (
    templateSettled(messages, 'personal_loan') ||
    templateSettled(messages, 'insurance') ||
    templateSettled(messages, 'credit_card')
  );
}

export function alreadyWelcomed(messages: { role: string; kind?: string; text: string; sendError?: string }[]): boolean {
  if (templateSettled(messages, 'welcome')) return true;
  const hits = messages.filter(
    (item) =>
      item.role === 'assistant' &&
      /loan chahiye ya insurance|do you need a loan or insurance|loan, insurance, or credit card/i.test(item.text),
  );
  if (hits.some((item) => !item.sendError)) return true;
  return hits.filter((item) => item.sendError).length >= 2;
}

export function alreadyKycStarted(messages: { role: string; kind?: string; text?: string; sendError?: string }[]): boolean {
  return messages.some((item) => {
    if (item.role !== 'assistant' || item.sendError) return false;
    if (item.kind === 'kyc' || item.kind === 'kyc_docs' || item.kind === 'under_review' || item.kind === 'rejected') {
      return true;
    }
    return /kyc verification is pending|account application is in progress|complete your kyc|in just 2 mins|received your kyc|working company name|your car loan application request has been received/i.test(
      item.text || '',
    );
  });
}

export function alreadyAdminMessaged(messages: { role: string; kind?: string }[]): boolean {
  return messages.some((item) => item.role === 'assistant' && item.kind === 'admin');
}

export function alreadyStatusSent(messages: { role: string; kind?: string; sendError?: string }[]): boolean {
  return templateSettled(messages, 'status');
}

export function alreadyKycDocsAsked(messages: { role: string; kind?: string; sendError?: string }[]): boolean {
  return templateSettled(messages, 'kyc_docs');
}

export function isKycStartClick(buttonId: string, text: string): boolean {
  const blob = `${buttonId} ${text}`.toLowerCase();
  return /kyc[\s_-]*start|start[\s_-]*kyc|complete[\s_-]*kyc/.test(blob);
}

export function isKycStatusClick(buttonId: string, text: string): boolean {
  const blob = `${buttonId} ${text}`.toLowerCase();
  if (/kyc[\s_-]*start|start[\s_-]*kyc|complete[\s_-]*kyc/.test(blob)) return false;
  return /application\s*status|status\s*check/.test(blob);
}

export function underReviewText(): string {
  return [
    'We have successfully received your KYC documents. ✅',
    '',
    'Your application is under review. We will update you soon. 🙏',
  ].join('\n');
}

/** Gentle note when an admin marks an application not approved. Sent once per phone. */
export function rejectedText(): string {
  return [
    'Thank you for applying with Apni Zaroorat. 🙏',
    '',
    'Sorry, your loan application could not be approved as it did not meet eligibility criteria.',
  ].join('\n');
}

function kycDocsIntro(): string {
  return 'To complete your KYC, please share clear photos or PDFs of these documents:';
}

/** Salaried applicants. Default when employment is missing. Vehicle loans use their own list. */
export function kycDocsRequestText(
  employment?: string | null,
  category?: string | null,
  name?: string | null,
): string {
  if (isVehicleLoanCategory(category)) {
    return [
      kycDocsIntro(),
      '',
      '1️⃣ PAN Card 🪪',
      '2️⃣ Aadhaar Card 🆔',
      '3️⃣ Passport-Size Photo 📸',
      '4️⃣ Vehicle Quotation 🚗 OR RC (if you have) 📄',
    ].join('\n');
  }
  const who = String(name ?? '').trim().replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').slice(0, 200);
  const hello = `Hello ${who ? `${who} ` : ''}Ji,`;
  const kind = String(employment ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (kind === 'self_employed' || kind === 'selfemployed') {
    return [
      hello,
      '',
      'To process your loan quickly, please share the following KYC documents here on WhatsApp:',
      '',
      '1️⃣ Photo, PAN Card & Aadhaar Card 🪪',
      '2️⃣ Last 6 Months’ Bank Statement 🏦',
      '3️⃣ Last 2 Years’ ITR / Udyam Certificate / GST Certificate 📄',
      '4️⃣ Electricity Bill 💡',
      '5️⃣ Permanent Address Proof (Voter ID / Passport, etc.) 🏠',
      '',
      'Team Apni Zaroorat',
    ].join('\n');
  }
  return [
    hello,
    '',
    'To process your loan quickly, please share the following KYC documents here on WhatsApp:',
    '1️⃣ PAN Card 🪪',
    '2️⃣ Aadhaar Card 🆔',
    '3️⃣ Last 6 Months’ Bank Statement 🏦',
    '4️⃣ Last 3 Months’ Salary Slips 📄',
    '5️⃣ Passport-Size Photo 📸',
  ].join('\n');
}
