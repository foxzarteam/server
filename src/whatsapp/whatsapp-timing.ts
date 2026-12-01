/** WhatsApp waits billed as serverless time — keep them short and in one place. */

export const WA_DELIVERY_ATTEMPTS = 5;
export const WA_DELIVERY_RETRY_MS = 200;
export const WA_LEAD_LOOKUP_MS = 1_200;
export const WA_STATUS_RETRY_MS = 2_000;
export const WA_GRAPH_SEND_BACKOFF_MS = 200;
export const WA_TEMPLATE_RETRY_MS = [2_000, 5_000, 8_000] as const;
