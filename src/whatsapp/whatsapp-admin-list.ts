import { adminBubbleText } from './whatsapp-admin-templates';
import {
  adminCustomerName,
  unreadCustomerCount,
  type ChatDoc,
  type ChatMessage,
  type EnquiryRow,
  type WhatsappEnquiryListItem,
} from './whatsapp-chat';

export function lastMessagePreview(last: ChatMessage | undefined): string {
  if (!last) return '';
  const text = adminBubbleText(last.id, last.text, null).trim();
  if (text) return text;
  if (last.waType === 'image') return 'Photo';
  return last.filename || (last.waType === 'document' ? 'File' : last.waType) || '';
}

export function enquiryToListItem(
  row: EnquiryRow,
  chat: ChatDoc,
  applicationName: string,
): WhatsappEnquiryListItem {
  const last = chat.messages[chat.messages.length - 1];
  return {
    id: row.id,
    phone: row.phone,
    profileName: adminCustomerName(chat.profileName, applicationName),
    lastMessage: lastMessagePreview(last),
    lastChatAt: row.last_chat_at,
    createdAt: row.created_at,
    unreadCount: unreadCustomerCount(chat),
  };
}
