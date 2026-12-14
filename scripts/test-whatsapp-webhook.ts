/**
 * WhatsApp Meta hub.verify_token handshake.
 * From server/:  npx ts-node --transpile-only scripts/test-whatsapp-webhook.ts
 */
import assert from 'assert';
import { createHmac } from 'crypto';
import { graphMessageBody, isGraphTimeout, isRetryableWhatsappSend, plainWhatsappSendError } from '../src/whatsapp/whatsapp-graph';
import { ADMIN_WA_TEMPLATES, adminBubbleText, buildAdminTemplateSend, findAdminWaTemplate, liveTemplateKey, normalizeMetaTemplates, pickApprovedTemplate, templateCanBeSent, templateMetaId, templatePersonName } from '../src/whatsapp/whatsapp-admin-templates';
import { applyConfirmTemplateName, buildApplyConfirmSend, CREDIT_CARD_SUBMIT_TEMPLATE } from '../src/whatsapp/whatsapp-apply-confirm';
import { whatsappHubChallenge, whatsappSignatureOk } from '../src/whatsapp/whatsapp-verify';
import { adminTargetPhone, canonicalWhatsappPhone, extractDeliveryUpdates, extractInboundMessages, looksLikeWhatsappMsisdn, phoneLookupKeys, shouldApplyDelivery } from '../src/whatsapp/whatsapp-inbound';
import { SerialQueue } from '../src/whatsapp/whatsapp-serial-queue';
import { decryptSettingsJson, encryptSettingsJson } from '../src/whatsapp/settings-crypto';
import { adminCustomerName, asChat, unreadCustomerCount } from '../src/whatsapp/whatsapp-chat';
import { buildApplicationKycSend, kycBodyName, kycChatText, kycGraphPayload, kycProductName, kycTemplateAlreadySent, KYC_START_BTN, KYC_TEMPLATE, KYC_TEMPLATE_ID, KYC_TEMPLATE_LANG } from '../src/whatsapp/whatsapp-kyc';
import { isGreeting, pickBotReply } from '../src/whatsapp/whatsapp-bot-rules';
import {
  alreadyAdminMessaged,
  alreadyKycDocsAsked,
  alreadyKycStarted,
  alreadyWelcomed,
  creditCardText,
  insuranceText,
  isKycStartClick,
  isKycStatusClick,
  kycDocsRequestText,
  rejectedText,
  personalLoanText,
  productChoice,
  productImageFilename,
  statusCheckText,
  withCachedProductImage,
  welcomeInteractive,
  welcomeText,
} from '../src/whatsapp/whatsapp-templates';

const expected = 'az_wa_test_token_value';

assert.strictEqual(
  whatsappHubChallenge({
    mode: 'subscribe',
    token: expected,
    challenge: '1234567890',
    expectedToken: expected,
  }),
  '1234567890',
);

assert.strictEqual(
  whatsappHubChallenge({
    mode: 'subscribe',
    token: 'wrong',
    challenge: '123',
    expectedToken: expected,
  }),
  null,
);

assert.strictEqual(
  whatsappHubChallenge({
    mode: 'unsubscribe',
    token: expected,
    challenge: '123',
    expectedToken: expected,
  }),
  null,
);

assert.strictEqual(
  whatsappHubChallenge({
    mode: 'subscribe',
    token: expected,
    challenge: '123',
    expectedToken: '',
  }),
  null,
);

const body = Buffer.from('{"object":"whatsapp_business_account"}');
const secret = 'test_app_secret';
const goodSig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
assert.strictEqual(whatsappSignatureOk(body, goodSig, secret), true);
assert.strictEqual(whatsappSignatureOk(body, goodSig, 'other'), false);
assert.strictEqual(whatsappSignatureOk(body, undefined, ''), false);
assert.strictEqual(whatsappSignatureOk(body, 'sha256=abcd', secret), false);

const inbound = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Riya' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '919876543210',
                id: 'wamid.1',
                type: 'text',
                text: { body: 'Hello' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(inbound.length, 1);
assert.strictEqual(inbound[0].phone, '919876543210');
assert.strictEqual(canonicalWhatsappPhone('9876543210'), '919876543210');
assert.strictEqual(adminTargetPhone('9876543210'), '919876543210');
assert.strictEqual(adminTargetPhone('+91 98765 43210'), '919876543210');
assert.strictEqual(adminTargetPhone('12345'), null);
assert.strictEqual(adminTargetPhone('5876543210'), null);
assert.strictEqual(canonicalWhatsappPhone('+91 98765 43210'), '919876543210');
assert.strictEqual(canonicalWhatsappPhone('919876543210'), '919876543210');
assert.strictEqual(inbound[0].text, 'Hello');
assert.strictEqual(inbound[0].buttonId, '');
assert.strictEqual(inbound[0].profileName, 'Riya');
assert.strictEqual(inbound[0].phoneNumberId, '');
const inboundLid = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Riya' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '123456789012345@lid',
                id: 'wamid.lid1',
                type: 'text',
                text: { body: 'Hi' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(inboundLid[0]?.phone, '919876543210');
assert.strictEqual(inboundLid[0]?.text, 'Hi');
const inboundLidDigits = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Riya' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '123456789012345',
                id: 'wamid.lid2',
                type: 'text',
                text: { body: 'Client reply' },
                context: { id: 'wamid.admin1' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(inboundLidDigits[0]?.phone, '919876543210');
assert.strictEqual(inboundLidDigits[0]?.text, 'Client reply');
assert.strictEqual(inboundLidDigits[0]?.contextId, 'wamid.admin1');
const inboundNoFrom = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Riya' }, wa_id: '919876543210', user_id: '555666777' }],
            messages: [
              {
                from_user_id: '555666777',
                id: 'wamid.nophone',
                type: 'text',
                text: { body: 'Hi from username' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(inboundNoFrom[0]?.phone, '919876543210');
assert.strictEqual(inboundNoFrom[0]?.text, 'Hi from username');
assert.strictEqual(looksLikeWhatsappMsisdn('123456789012345'), false);
assert.strictEqual(looksLikeWhatsappMsisdn('919876543210'), true);
assert.deepStrictEqual(extractInboundMessages({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: { statuses: [{ id: '1' }] } }] }] }), []);
assert.deepStrictEqual(
  extractDeliveryUpdates({
    entry: [{
      changes: [{
        value: {
          statuses: [{
            id: 'wamid.HBgMOTE5MzUyOTg0MTE5',
            status: 'failed',
            recipient_id: '919999999999',
            errors: [{ code: 131030, title: 'Recipient not in allowed list' }],
          }],
        },
      }],
    }],
  }),
  [{
    phone: '919999999999',
    waMessageId: 'wamid.HBgMOTE5MzUyOTg0MTE5',
    status: 'failed',
    error: '131030: Recipient not in allowed list',
  }],
);
assert.strictEqual(
  extractDeliveryUpdates({
    entry: [{
      changes: [{
        value: {
          statuses: [{
            id: 'wamid.HBgDelivered12345',
            status: 'delivered',
            recipient_id: '123456789012345',
          }],
        },
      }],
    }],
  })[0]?.status,
  'delivered',
);
assert.strictEqual(shouldApplyDelivery('sent', 'delivered'), true);
assert.strictEqual(shouldApplyDelivery('delivered', 'sent'), false);
assert.strictEqual(shouldApplyDelivery('delivered', 'failed'), false);
assert.strictEqual(shouldApplyDelivery('sent', 'failed'), true);
assert.strictEqual(
  asChat({
    messages: [{ id: 'a1', role: 'assistant', text: 'hi', waMessageId: 'wamid.abc+def/ghi=' }],
  }).messages[0].waMessageId,
  'wamid.abc+def/ghi=',
);
assert.ok(/test mode/i.test(plainWhatsappSendError('131030: Recipient phone number not in allowed list')));
assert.ok(/24 hours/i.test(plainWhatsappSendError('131047: Re-engagement message')));
assert.ok(/marketing/i.test(plainWhatsappSendError('131049: This message was not delivered to maintain healthy ecosystem engagement.')));

const sealed = encryptSettingsJson({ accessToken: 'secret-token' });
assert.notStrictEqual(sealed, 'secret-token');
assert.deepStrictEqual(decryptSettingsJson(sealed), { accessToken: 'secret-token' });
assert.strictEqual(decryptSettingsJson('nope'), null);

const click = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Gaurav' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '919876543210',
                id: 'wamid.2',
                type: 'interactive',
                interactive: { button_reply: { id: 'personal_loan', title: 'Personal Loan' } },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(click[0].buttonId, 'personal_loan');
assert.strictEqual(productChoice(click[0].buttonId, click[0].text), 'personal_loan');
assert.strictEqual(productChoice('insurance', 'Insurance'), 'insurance');
assert.strictEqual(productChoice('credit_card', 'Credit Card'), 'credit_card');
assert.deepStrictEqual(
  welcomeInteractive('hi').interactive.action.buttons.map((btn) => btn.reply.title),
  ['Loan', 'Insurance', 'Credit Card'],
);
assert.ok(/Loan, Insurance, or Credit Card/.test(welcomeText('Gaurav')));
assert.ok(!/Personal Loan/.test(welcomeText('Gaurav')));
assert.ok(!/Navya/i.test(welcomeText('Gaurav')));
assert.ok(/apnizaroorat.com\/products\/loans\//.test(personalLoanText('Gaurav')));
assert.ok(/\n\nThe best loan options/.test(personalLoanText('Gaurav')));
assert.ok(/\n\nHealth, Bike, Life/.test(insuranceText('Gaurav')));
assert.ok(/apnizaroorat.com\/products\/insurance\//.test(insuranceText('Gaurav')));
assert.ok(/Health, Bike, Life/.test(insuranceText('Gaurav')));
assert.ok(/apnizaroorat.com\/products\/credit-card\//.test(creditCardText('Gaurav')));
assert.ok(!/50 Lakh/i.test(personalLoanText('Gaurav')));
const loanImage = {
  id: 'ai:loan',
  role: 'assistant' as const,
  text: personalLoanText('Gaurav'),
  at: '2026-01-01T00:00:00.000Z',
  kind: 'personal_loan' as const,
  filename: 'wa_loa.jpg',
};
const loanLinked = withCachedProductImage(loanImage, '');
assert.strictEqual(loanLinked.mediaId, undefined);
assert.ok(loanLinked.mediaUrl?.endsWith('/images/whatsapp/wa_loa.jpg'));
const loanCached = withCachedProductImage(loanImage, 'media-1');
assert.strictEqual(loanCached.mediaId, 'media-1');
assert.strictEqual(loanCached.mediaUrl, undefined);
const loanBody = graphMessageBody('919876543210', loanLinked) as { type?: string; image?: { link?: string } };
assert.strictEqual(loanBody.type, 'image');
assert.ok(loanBody.image?.link?.endsWith('/images/whatsapp/wa_loa.jpg'));
const insLinked = withCachedProductImage({ ...loanImage, kind: 'insurance', filename: 'wa_ins.jpg', text: insuranceText('Gaurav') }, '');
assert.ok(insLinked.mediaUrl?.endsWith('/images/whatsapp/wa_ins.jpg'));
const cardLinked = withCachedProductImage(
  { ...loanImage, kind: 'credit_card', filename: 'creditcard.jpg', text: creditCardText('Gaurav') },
  '',
);
assert.ok(cardLinked.mediaUrl?.endsWith('/images/whatsapp/creditcard.jpg'));
assert.strictEqual(productImageFilename('credit_card'), 'creditcard.jpg');
assert.ok(alreadyWelcomed([{ role: 'assistant', kind: 'welcome', text: welcomeText('Gaurav') }]));
assert.ok(!alreadyWelcomed([{ role: 'assistant', kind: 'welcome', text: welcomeText('Gaurav'), sendError: 'timeout' }]));
assert.ok(!alreadyWelcomed([{ role: 'user', text: 'Hi' }]));

assert.strictEqual(kycBodyName('  Raju   Patel\n'), 'Raju Patel');
assert.strictEqual(kycProductName('personal_loan'), 'Personal Loan');
assert.strictEqual(kycProductName('home_loan'), 'Home Loan');
assert.strictEqual(kycProductName('insurance'), 'Insurance');
assert.strictEqual(kycProductName('insurance', 'health_insurance'), 'Health Insurance');
const kycPayload = kycGraphPayload('919876543210', 'Raju Patel', 'insurance', 'en_GB') as {
  template: { name: string; language: { code: string }; components: { parameters: { text: string }[] }[] };
};
assert.strictEqual(kycPayload.template.name, 'kyc_application');
assert.strictEqual(KYC_TEMPLATE, 'kyc_application');
assert.strictEqual(kycTemplateAlreadySent([{ id: 'kyc:919000000000', sent: true }]), true);
assert.strictEqual(kycTemplateAlreadySent([{ id: 'kyc:919000000000', sendError: 'timeout' }]), false);
assert.strictEqual(kycTemplateAlreadySent([{ id: 'tpl:personal_loan_kyc:1', sent: true }]), false);
assert.strictEqual(isRetryableWhatsappSend('The operation was aborted due to timeout'), true);
assert.strictEqual(isRetryableWhatsappSend('131030: Recipient not in allowed list'), false);
assert.strictEqual(isRetryableWhatsappSend('131026: Message undeliverable'), false);
assert.strictEqual(KYC_TEMPLATE_LANG, 'en_GB');
assert.strictEqual(kycPayload.template.language.code, KYC_TEMPLATE_LANG);
assert.strictEqual(kycPayload.template.components[0].parameters.length, 1);
assert.strictEqual(kycPayload.template.components[0].parameters[0].text, 'Raju Patel');
assert.strictEqual(KYC_TEMPLATE_ID, '3762103050596977');
assert.strictEqual(templateMetaId(KYC_TEMPLATE), KYC_TEMPLATE_ID);
const kycBuilt = buildApplicationKycSend(
  '919876543210',
  {
    name: 'kyc_application',
    language: 'en_GB',
    components: [
      {
        type: 'BODY',
        text: 'Dear {{1}},\n\nPlease reply with these details to complete your KYC:\n\nWorking Company Name:',
      },
    ],
  },
  'Atul',
);
assert.ok(!('error' in kycBuilt));
if (!('error' in kycBuilt)) {
  assert.ok(kycBuilt.text.startsWith('Dear Atul,'));
  assert.ok(kycBuilt.text.includes('Working Company Name:'));
  const tpl = kycBuilt.payload.template as { name: string; language: { code: string }; components: { parameters: { text: string }[] }[] };
  assert.strictEqual(tpl.name, 'kyc_application');
  assert.strictEqual(tpl.language.code, 'en_GB');
  assert.strictEqual(tpl.components[0].parameters[0].text, 'Atul');
}
assert.ok(kycChatText('Atul').startsWith('Dear Atul,'));
assert.ok(alreadyKycStarted([{ role: 'assistant', kind: 'kyc' }]));
assert.ok(!alreadyKycStarted([{ role: 'assistant', kind: 'kyc', sendError: 'timeout' }]));
assert.ok(!alreadyKycStarted([{ role: 'assistant', kind: 'welcome' }]));
assert.ok(
  alreadyKycStarted([
    {
      role: 'assistant',
      kind: 'admin',
      text: 'Hello Ramsingh Yadav Ji,\n\nYour Car Loan application request has been received by Apni Zaroorat.',
    },
  ]),
);
assert.strictEqual(asChat({ messages: [{ id: 'kyc:1', role: 'assistant', kind: 'kyc', text: 'x' }] }).messages[0].kind, 'kyc');
const raced = asChat({
  messages: [
    { id: 'u1', role: 'user', text: 'Check Application Status', at: '2026-10-27T10:32:00.000Z' },
    { id: 'ai:u1', role: 'assistant', kind: 'status', text: 'Check your application status', at: '2026-10-27T10:32:05.000Z' },
    { id: 'kyc:lead1', role: 'assistant', kind: 'kyc', text: 'Dear Jeevraj. KYC is pending', at: '2026-10-27T10:32:20.000Z' },
  ],
});
assert.deepStrictEqual(raced.messages.map((item) => item.id), ['kyc:lead1', 'u1', 'ai:u1']);
const kycBtn = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Atul' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '919876543210',
                id: 'wamid.kyc',
                type: 'button',
                button: { payload: 'Haan, KYC Start Karein', text: 'Haan, KYC Start Karein' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.ok(isKycStartClick(kycBtn[0].buttonId, kycBtn[0].text));
assert.ok(isKycStartClick('Haan, KYC Start Karein', ''));
assert.ok(isKycStartClick('', 'Haan, KYC Start Karein'));
assert.ok(isKycStartClick('Complete KYC', ''));
assert.ok(isKycStartClick('', 'Complete KYC'));
assert.ok(isKycStartClick('Start KYC', ''));
assert.ok(isKycStartClick('kyc_start', ''));
assert.ok(!isKycStartClick('Application Status Check Karein', ''));
assert.ok(isKycStatusClick('Application Status Check Karein', ''));
assert.ok(isKycStatusClick('', 'Application Status Check Karein'));
assert.ok(!isKycStatusClick('Haan, KYC Start Karein', ''));
assert.ok(!isKycStatusClick('Haan, KYC Start Karein', 'Application Status Check Karein'));
assert.ok(isKycStatusClick('Check Application Status', ''));
assert.ok(!isKycStatusClick('Complete KYC', ''));
const statusText = statusCheckText();
const statusPayload = graphMessageBody('919876543210', {
  id: 'ai:status',
  role: 'assistant',
  text: statusText,
  at: '2026-01-01T00:00:00.000Z',
  kind: 'status',
  waType: 'text',
}) as { text?: { preview_url?: boolean; body?: string } };
assert.strictEqual(statusPayload?.text?.preview_url, false);
assert.ok(/registered phone number/i.test(statusText));
assert.ok(statusText.includes('https://apnizaroorat.com/customer/login'));
assert.ok(!statusText.includes('customer/login/'));
assert.ok(/click here/.test(statusText));
assert.ok(/📱/.test(statusText));
assert.ok(/👇/.test(statusText));
assert.ok(!/1️⃣/.test(statusText));
assert.ok(!/\.gif/i.test(statusText));
assert.strictEqual(asChat({ messages: [{ id: 'st:1', role: 'assistant', kind: 'status', text: 'x' }] }).messages[0].kind, 'status');
assert.ok(alreadyAdminMessaged([{ role: 'assistant', kind: 'admin' }]));
assert.ok(!alreadyAdminMessaged([{ role: 'assistant', kind: 'welcome' }]));
assert.ok(alreadyKycDocsAsked([{ role: 'assistant', kind: 'kyc_docs' }]));
assert.ok(!alreadyKycDocsAsked([{ role: 'assistant', kind: 'kyc_docs', sendError: 'timeout' }]));
const docs = kycDocsRequestText('salaried', null, 'Rahul');
assert.ok(docs.startsWith('Hello Rahul Ji,'));
assert.ok(/To process your loan quickly/.test(docs));
assert.ok(!/loan application/.test(docs));
assert.ok(/PAN Card/.test(docs));
assert.ok(/Aadhaar Card/.test(docs));
assert.ok(/Bank Statement/.test(docs));
assert.ok(/Salary Slips/.test(docs));
assert.ok(/Passport-Size Photo/.test(docs));
assert.ok(!/CIBIL/.test(docs));
assert.ok(!/ITR/.test(docs));
assert.ok(!/Thank you/.test(docs));
const businessDocs = kycDocsRequestText('self_employed', null, 'Raju Patel');
assert.ok(businessDocs.startsWith('Hello Raju Patel Ji,'));
assert.ok(/To process your loan quickly/.test(businessDocs));
assert.ok(/1️⃣ Photo, PAN Card & Aadhaar Card 🪪/.test(businessDocs));
assert.ok(/2️⃣ Last 6 Months’ Bank Statement 🏦/.test(businessDocs));
assert.ok(/3️⃣ Last 2 Years’ ITR \/ Udyam Certificate \/ GST Certificate 📄/.test(businessDocs));
assert.ok(/4️⃣ Electricity Bill 💡/.test(businessDocs));
assert.ok(/5️⃣ Permanent Address Proof \(Voter ID \/ Passport, etc.\) 🏠/.test(businessDocs));
assert.ok(businessDocs.endsWith('Team Apni Zaroorat'));
assert.ok(!/Salary Slips/.test(businessDocs));
assert.ok(!/whichever is available/.test(businessDocs));
assert.strictEqual(kycDocsRequestText('salaried', null, 'Rahul'), docs);
const vehicleDocs = kycDocsRequestText('self_employed', 'vehicle_loan');
assert.ok(/PAN Card/.test(vehicleDocs));
assert.ok(/Aadhaar Card/.test(vehicleDocs));
assert.ok(/Passport-Size Photo/.test(vehicleDocs));
assert.ok(/Vehicle Quotation 🚗 OR RC \(if you have\)/.test(vehicleDocs));
assert.ok(!/5️⃣/.test(vehicleDocs));
assert.ok(!/Salary Slips/.test(vehicleDocs));
assert.ok(!/Bank Statement/.test(vehicleDocs));
assert.ok(!/ITR/.test(vehicleDocs));
assert.strictEqual(kycDocsRequestText(null, 'vehicle_loan'), vehicleDocs);

const rejectedNote = rejectedText();
assert.strictEqual(rejectedNote.split('\n').filter((line) => line.trim()).length, 2);
assert.ok(rejectedNote.includes('Thank you for applying with Apni Zaroorat. 🙏'));
assert.ok(rejectedNote.includes('could not be approved'));
assert.strictEqual(asChat({ messages: [{ id: 'docs:1', role: 'assistant', kind: 'kyc_docs', text: 'x' }] }).messages[0].kind, 'kyc_docs');
const kycView = kycChatText('Atul', 'personal_loan');
assert.ok(/Dear Atul,/.test(kycView));
assert.ok(kycView.startsWith('Dear Atul,'));
assert.ok(!/Working Company Name:/.test(kycView));
assert.strictEqual(KYC_START_BTN, 'Complete KYC');

const pdfIn = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            contacts: [{ profile: { name: 'Atul' }, wa_id: '919876543210' }],
            messages: [
              {
                from: '919876543210',
                id: 'wamid.pdf',
                type: 'document',
                document: { id: 'media-pdf-1', mime_type: 'application/pdf', filename: 'pan.pdf', caption: '' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(pdfIn[0].waType, 'document');
assert.strictEqual(pdfIn[0].mediaId, 'media-pdf-1');
assert.strictEqual(pdfIn[0].filename, 'pan.pdf');
const barePhoto = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ value: { messages: [{ from: '919876543210', id: 'wamid.photo', type: 'image', image: { id: 'media-only-id' } }] } }] }],
});
assert.strictEqual(barePhoto[0].mediaId, 'media-only-id');
assert.strictEqual(barePhoto[0].waType, 'image');

const hiddenFile = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            messages: [
              {
                from: '919876543210',
                id: 'wamid.hidden',
                type: 'unsupported',
                document: { id: 'media-doc-9', mime_type: 'application/pdf', filename: 'statement.pdf' },
                errors: [{ code: 131051, title: 'Message type unknown' }],
              },
              {
                from: '919876543210',
                id: 'wamid.photo-doc',
                type: 'document',
                document: { id: 'media-jpg', mime_type: 'image/jpeg', filename: 'aadhaar.jpg' },
              },
              {
                from: '919876543210',
                id: 'wamid.edit',
                type: 'unsupported',
                unsupported: { type: 'edit' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(hiddenFile.length, 2);
assert.strictEqual(hiddenFile[0].mediaId, 'media-doc-9');
assert.strictEqual(hiddenFile[0].waType, 'document');
assert.strictEqual(hiddenFile[0].filename, 'statement.pdf');
assert.strictEqual(hiddenFile[1].waType, 'image');
assert.strictEqual(hiddenFile[1].mediaId, 'media-jpg');
assert.ok(!hiddenFile.some((item) => /unsupported/i.test(item.text)));

const album = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            messages: [
              {
                from: '919876543210',
                id: 'wamid.album',
                type: 'unsupported',
                errors: [{ code: 131051, title: 'Message type unknown' }],
              },
              {
                from: '919876543210',
                id: 'wamid.shot1',
                type: 'image',
                image: { id: 'media-1', mime_type: 'image/jpeg' },
              },
              {
                from: '919876543210',
                id: 'wamid.shot2',
                type: 'image',
                image: { id: 'media-2', mime_type: 'image/jpeg' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(album.length, 2);
assert.ok(album.every((item) => item.mediaId));

const notice = 'This file did not come through. Ask the customer to send it again as a photo or PDF.';
const withPhotos = asChat({
  messages: [
    { id: 'miss', role: 'user', text: notice, at: '2026-10-14T01:15:00.000Z' },
    { id: 'pic', role: 'user', text: 'Photo', at: '2026-10-14T01:15:02.000Z', waType: 'image', mediaId: 'media-1' },
  ],
});
assert.strictEqual(withPhotos.messages.length, 1);
assert.strictEqual(withPhotos.messages[0].id, 'pic');
const alone = asChat({
  messages: [{ id: 'miss', role: 'user', text: notice, at: '2026-10-14T01:15:00.000Z' }],
});
assert.strictEqual(alone.messages.length, 1);
assert.strictEqual(alone.messages[0].text, notice);

const voice = extractInboundMessages({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          value: {
            messages: [
              {
                from: '919876543210',
                id: 'wamid.voice',
                type: 'audio',
                audio: { id: 'media-voice', mime_type: 'audio/ogg', voice: true },
              },
              {
                from: '919876543210',
                id: 'wamid.anyfile',
                type: 'unsupported',
                file: { id: 'media-zip', mime_type: 'application/zip', filename: 'papers.zip', sha256: 'abc' },
              },
            ],
          },
        },
      ],
    },
  ],
});
assert.strictEqual(voice[0].waType, 'audio');
assert.strictEqual(voice[0].mediaId, 'media-voice');
assert.strictEqual(voice[1].waType, 'document');
assert.strictEqual(voice[1].filename, 'papers.zip');
assert.strictEqual(voice[1].mediaId, 'media-zip');
assert.ok(isGraphTimeout('The operation was aborted due to timeout'));
assert.ok(!isGraphTimeout('131047: Message expired'));

assert.ok(isGreeting('Hello'));
assert.ok(isGreeting('hi'));
assert.ok(isGreeting('Namaste'));
assert.ok(isGreeting('hello 👋'));
assert.ok(!isGreeting('I need a loan update'));
const idle = { kyc: false, kycDocs: false, welcomed: false, offered: false, thanked: false };
assert.strictEqual(pickBotReply('', 'Hello', idle).kind, 'welcome');
assert.strictEqual(pickBotReply('', 'Hello', { ...idle, welcomed: true }).kind, null);
assert.strictEqual(pickBotReply('', 'Hello', { ...idle, kyc: true, welcomed: false }).kind, null);
assert.strictEqual(pickBotReply('', '?', { ...idle, kyc: true }).kind, null);
assert.strictEqual(pickBotReply('personal_loan', '', { ...idle, kyc: true }).kind, null);
assert.strictEqual(pickBotReply('insurance', '', { ...idle, kyc: true }).kind, null);
assert.ok(alreadyKycStarted([{ role: 'assistant', text: 'Dear Atul. Your account application is in progress. KYC verification is pending. Complete it in just 2 mins' }]));
assert.ok(!alreadyKycStarted([{ role: 'user', text: 'KYC verification is pending' }]));
assert.strictEqual(pickBotReply('', 'Okay which bank ?', { ...idle, kyc: true, welcomed: false }).kind, null);
assert.ok(alreadyKycStarted([{ role: 'assistant', text: 'To complete your KYC, please share clear photos or PDFs of these documents:' }]));
assert.ok(alreadyKycStarted([{ role: 'assistant', kind: 'under_review', text: 'We have successfully received your KYC documents.' }]));
assert.ok(alreadyKycStarted([{ role: 'assistant', text: 'We have successfully received your KYC documents. Your application is under review.' }]));
assert.strictEqual(pickBotReply('Haan, KYC Start Karein', '', idle).kind, 'kyc_docs');
assert.strictEqual(pickBotReply('Complete KYC', '', idle).kind, 'kyc_docs');
assert.strictEqual(pickBotReply('Application Status Check Karein', '', idle).kind, 'status');
assert.strictEqual(pickBotReply('Application Status Check Karein', '', { ...idle, statusSent: true }).kind, null);
assert.strictEqual(pickBotReply('personal_loan', '', idle).kind, 'personal_loan');
assert.strictEqual(pickBotReply('personal_loan', '', { ...idle, loanOffered: true }).kind, null);
assert.strictEqual(pickBotReply('personal_loan', '', { ...idle, product: 'personal_loan' }).kind, 'personal_loan');
assert.strictEqual(pickBotReply('insurance', '', { ...idle, loanOffered: true }).kind, 'insurance');
assert.strictEqual(pickBotReply('insurance', '', { ...idle, insuranceOffered: true }).kind, null);
assert.strictEqual(pickBotReply('credit_card', '', idle).kind, 'credit_card');
assert.strictEqual(pickBotReply('credit_card', '', { ...idle, creditCardOffered: true }).kind, null);
assert.strictEqual(pickBotReply('personal_loan', '', { ...idle, product: 'insurance', loanOffered: true }).kind, null);
assert.strictEqual(pickBotReply('', 'thanks', { ...idle, welcomed: true }).kind, null);

const unreadChat = asChat({
  adminReadAt: '2026-10-13T10:00:00.000Z',
  messages: [
    { id: 'u1', role: 'user', text: 'old', at: '2026-10-13T09:00:00.000Z' },
    { id: 'a1', role: 'assistant', text: 'reply', at: '2026-10-13T10:30:00.000Z' },
    { id: 'u2', role: 'user', text: 'new', at: '2026-10-13T11:00:00.000Z' },
    { id: 'u3', role: 'user', text: 'newer', at: '2026-10-13T11:05:00.000Z' },
  ],
});
assert.strictEqual(unreadCustomerCount(unreadChat), 2);
assert.strictEqual(unreadCustomerCount(asChat({ messages: unreadChat.messages })), 0);
assert.strictEqual(adminCustomerName('Jayu Patel', 'Jayu Kumar'), 'Jayu Kumar');
assert.strictEqual(adminCustomerName('Jayu Patel', ''), 'Jayu Patel');
assert.strictEqual(adminCustomerName('Jayu Patel', '   '), 'Jayu Patel');

assert.strictEqual(ADMIN_WA_TEMPLATES.length, 12);
assert.strictEqual(findAdminWaTemplate('car_loan_150')?.metaName, 'car_loan_150');
assert.strictEqual(templateMetaId('car_loan_150'), '1693681688820850');
assert.strictEqual(CREDIT_CARD_SUBMIT_TEMPLATE, 'fd_credit_card_request');
assert.strictEqual(applyConfirmTemplateName('credit_card'), 'fd_credit_card_request');
assert.strictEqual(applyConfirmTemplateName('credit_card', 'fd'), 'fd_credit_card_request');
assert.strictEqual(applyConfirmTemplateName('credit_card', 'normal'), 'fd_credit_card_request');
assert.strictEqual(findAdminWaTemplate('fd_credit_card_request')?.metaName, 'fd_credit_card_request');
assert.strictEqual(templateMetaId('fd_credit_card_request'), '2773659176470801');
assert.strictEqual(findAdminWaTemplate('eligibility_check')?.metaName, 'eligibility_check');
assert.strictEqual(findAdminWaTemplate('eligibility_check')?.kyc, false);
assert.strictEqual(templateMetaId('eligibility_check'), '2314483769400499');
assert.strictEqual(findAdminWaTemplate('idfc_utm')?.metaName, 'idfc_utm');
assert.strictEqual(findAdminWaTemplate('idfc_utm')?.kyc, false);
assert.strictEqual(templateMetaId('idfc_utm'), '1153058484011214');
const fdCredit = buildApplyConfirmSend(
  '919876543210',
  {
    name: 'fd_credit_card_request',
    language: 'en',
    components: [
      {
        type: 'BODY',
        text: 'Hello {{1}} Ji,\n\nYour {{2}} application request has been received by Apni Zaroorat.',
      },
    ],
  },
  'credit_card',
  'Priya Shah',
  undefined,
  undefined,
  'fd',
);
if ('error' in fdCredit) throw new Error(fdCredit.error);
assert.ok(fdCredit.text.startsWith('Hello Priya Shah Ji,'));
assert.ok(fdCredit.text.includes('Your FD Credit Card application request'));
const fdCreditBody = (fdCredit.payload.template as { name?: string; components?: { parameters?: { text?: string }[] }[] });
assert.strictEqual(fdCreditBody.name, 'fd_credit_card_request');
assert.strictEqual(fdCreditBody.components?.[0]?.parameters?.[0]?.text, 'Priya Shah');
assert.strictEqual(fdCreditBody.components?.[0]?.parameters?.[1]?.text, 'FD Credit Card');
const normalCredit = buildApplyConfirmSend(
  '919876543210',
  {
    name: 'fd_credit_card_request',
    language: 'en',
    components: [
      {
        type: 'BODY',
        text: 'Hello {{1}} Ji,\n\nYour {{2}} application request has been received by Apni Zaroorat.',
      },
    ],
  },
  'credit_card',
  'Amit',
  undefined,
  undefined,
  'normal',
);
if ('error' in normalCredit) throw new Error(normalCredit.error);
assert.ok(normalCredit.text.includes('Your Normal Credit Card application request'));
const carLoan150 = buildAdminTemplateSend(
  '919876543210',
  {
    name: 'car_loan_150',
    language: 'en',
    status: 'APPROVED',
    components: [
      {
        type: 'BODY',
        text: 'Hello {{1}} Ji, Your Car Loan application request has been received by Apni Zaroorat.',
      },
    ],
  },
  'Rahul Sharma',
);
if ('error' in carLoan150) throw new Error(carLoan150.error);
assert.ok(carLoan150.text.startsWith('Hello Rahul Sharma Ji,'));
const carLoanBody = (carLoan150.payload.template as { components?: { parameters?: { text?: string }[] }[] }).components?.[0];
assert.strictEqual(carLoanBody?.parameters?.[0]?.text, 'Rahul Sharma');
assert.strictEqual(findAdminWaTemplate('self_employed_kyc')?.label, 'Self employee KYC');
assert.strictEqual(findAdminWaTemplate('self_employed_kyc')?.kyc, true);
assert.strictEqual(findAdminWaTemplate('reject_template')?.label, 'Reject Application');
assert.strictEqual(findAdminWaTemplate('reject_template')?.kyc, false);
assert.strictEqual(findAdminWaTemplate('kyc_application'), null);
assert.strictEqual(findAdminWaTemplate('personal_loan_kyc')?.kyc, true);
assert.strictEqual(findAdminWaTemplate('call_not_answered_followup')?.kyc, false);
assert.strictEqual(findAdminWaTemplate('nope'), null);
const approved = pickApprovedTemplate(
  [
    { name: 'personal_loan_kyc', status: 'APPROVED', language: 'en', components: [] },
    { name: 'personal_loan_kyc', status: 'APPROVED', language: 'en_GB', components: [] },
    { name: 'personal_loan_kyc', status: 'PENDING', language: 'en_US', components: [] },
  ],
  'personal_loan_kyc',
);
assert.strictEqual(approved?.language, 'en');
assert.strictEqual(templateCanBeSent('ACTIVE'), true);
assert.strictEqual(templateCanBeSent(''), true);
assert.strictEqual(templateCanBeSent('PENDING'), false);
const active = pickApprovedTemplate(
  normalizeMetaTemplates([{ name: 'vehicle_purchase_kyc', status: 'ACTIVE', language: { code: 'en' }, components: [] }]),
  'vehicle_purchase_kyc',
);
assert.strictEqual(active?.language, 'en');
assert.strictEqual(templateMetaId('kyc_application'), '3762103050596977');
assert.strictEqual(templateMetaId('vehicle_purchase_kyc'), '2020701738620974');
assert.strictEqual(templateMetaId('call_not_answered_followup'), '1429874262035888');
assert.strictEqual(templateMetaId('reject_template'), '2397652557726837');
assert.strictEqual(templateMetaId('improve_cibil_score'), '2490611038136927');
assert.strictEqual(findAdminWaTemplate('improve_cibil_score')?.kyc, false);
const improveCibilView = adminBubbleText('tpl:improve_cibil_score:1:ab', 'Dear Gaurav Ji,', {
  name: 'improve_cibil_score',
  language: 'en',
  components: [
    {
      type: 'BODY',
      text: 'Dear {{1}} Ji,\n\nYour personal loan could not be approved, but we can still provide you 3 good options:',
    },
  ],
});
assert.ok(improveCibilView.startsWith('Dear Gaurav Ji,'));
assert.ok(!/Ji Ji/i.test(improveCibilView));
assert.strictEqual(templateMetaId('self_employed_kyc'), '1143750884876894');
assert.strictEqual(
  liveTemplateKey(
    'kyc:919352984119',
    'Dear Pawan Menaria. Your account application is in progress. KYC verification is pending. Complete it in just 2 mins',
  ),
  'kyc_application',
);
assert.ok(
  adminBubbleText(
    'kyc:919352984119',
    'Dear Pawan Menaria. Your account application is in progress. KYC verification is pending. Complete it in just 2 mins',
    {
      name: 'kyc_application',
      language: 'en_GB',
      components: [
        {
          type: 'BODY',
          text: 'Dear {{1}},\n\nPlease reply with these details to complete your KYC:\n\nWorking Company Name:',
        },
      ],
    },
  ).includes('Working Company Name:'),
);
assert.strictEqual(liveTemplateKey('tpl:vehicle_refinance_kyc:1:ab', 'Namaste fyy ji'), 'vehicle_refinance_kyc');
assert.strictEqual(liveTemplateKey('tpl:vehicle_refinance_kyc:1:ab', 'Namaste fyy ji,\n\nfull'), '');
const expanded = adminBubbleText('tpl:vehicle_refinance_kyc:1:ab', 'Namaste fyy ji', {
  name: 'vehicle_refinance_kyc',
  language: 'en',
  components: [{ type: 'BODY', text: 'Namaste {{1}} ji,\n\nSecond line from Meta' }],
});
assert.ok(expanded.includes('Namaste fyy ji,'));
assert.ok(expanded.includes('Second line from Meta'));
assert.strictEqual(adminBubbleText('tpl:vehicle_refinance_kyc:1:ab', 'Namaste fyy ji', null), 'Namaste fyy ji');
assert.strictEqual(templatePersonName('  Raju Patel ', 'WhatsApp user'), 'Raju Patel');
assert.strictEqual(templatePersonName('', 'Gayathri'), 'Gayathri');
assert.strictEqual(templatePersonName('Customer', 'Mikhail'), 'Mikhail');
assert.strictEqual(templatePersonName('WhatsApp user', ''), '');
const built = buildAdminTemplateSend(
  '919876543210',
  {
    name: 'personal_loan_kyc',
    language: 'en_GB',
    components: [
      { type: 'BODY', text: 'Dear {{1}}, complete your personal loan KYC.' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Complete KYC' }] },
    ],
  },
  'Raju Patel',
);
assert.ok(!('error' in built));
if (!('error' in built)) {
  assert.strictEqual(built.text, 'Dear Raju Patel, complete your personal loan KYC.');
const fullBody = buildAdminTemplateSend(
  '919876543210',
  {
    name: 'vehicle_refinance_kyc',
    language: 'en',
    components: [
      {
        type: 'BODY',
        text: 'Namaste {{1}} ji,\n\nAapke Vehicle Loan ka KYC verification complete karne ke liye, kripya in 3 documents ki photo yahin bhej dijiye:\n\n1️⃣ Aadhaar Card (Front aur Back)\n2️⃣ PAN Card\n3️⃣ Gaadi ki RC\n\nDocuments milte hi hum aage ka process start kar denge.\n\nTeam\nApni Zaroorat',
      },
    ],
  },
  'Golu',
);
assert.ok(!('error' in fullBody));
if (!('error' in fullBody)) {
  assert.ok(fullBody.text.includes('Namaste Golu ji,'));
  assert.ok(fullBody.text.includes('1️⃣ Aadhaar Card (Front aur Back)'));
  assert.ok(fullBody.text.includes('3️⃣ Gaadi ki RC'));
}
  assert.deepStrictEqual(built.buttons, ['Complete KYC']);
  const template = built.payload.template as { name: string; components: { parameters: { text: string }[] }[] };
  assert.strictEqual(template.name, 'personal_loan_kyc');
  assert.strictEqual(template.components[0].parameters[0].text, 'Raju Patel');
}
const mediaHeader = buildAdminTemplateSend(
  '919876543210',
  { name: 'personal_loan_kyc', language: 'en', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hello' }] },
  'Raju',
);
assert.ok('error' in mediaHeader);
const withButtons = asChat({
  messages: [{ id: 'tpl:1', role: 'assistant', kind: 'kyc', text: 'Dear Raju', buttons: ['Complete KYC', ''] }],
});
assert.deepStrictEqual(withButtons.messages[0].buttons, ['Complete KYC']);

const lookup = phoneLookupKeys('9876543210');
assert.ok(lookup.includes('919876543210'));
assert.ok(lookup.includes('9876543210'));
assert.ok(lookup.includes('+919876543210'));
assert.deepStrictEqual(phoneLookupKeys('919876543210').sort(), lookup.sort());

void (async () => {
  const queue = new SerialQueue();
  const order: number[] = [];
  await Promise.all([
    queue.enqueue('a', async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(1);
    }),
    queue.enqueue('a', async () => {
      order.push(2);
    }),
  ]);
  assert.deepStrictEqual(order, [1, 2]);
  let failed = false;
  await queue.enqueue('b', async () => {
    throw new Error('boom');
  }).catch(() => {
    failed = true;
  });
  assert.strictEqual(failed, true);
  await queue.enqueue('b', async () => {
    order.push(3);
  });
  assert.ok(order.includes(3));
  console.log('test-whatsapp-webhook: all asserts passed');
})();
