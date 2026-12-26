import { Inject, Injectable } from '@nestjs/common';
import { SupabaseClient } from '@supabase/supabase-js';
import { SUPABASE_CLIENT } from '../config/supabase';
import { TABLE_OTP_SESSIONS } from '../common/constants';

/**
 * OTP SMS is disabled. This service only reads/cleans leftover `otp_sessions`
 * rows for lead lists and CRM lead delete.
 */
@Injectable()
export class OtpService {
  constructor(@Inject(SUPABASE_CLIENT) private readonly supabase: SupabaseClient) {}

  private get otpSessions() {
    return this.supabase.from(TABLE_OTP_SESSIONS);
  }

  /** Verified OTP timestamps per mobile (for attaching otp_verified to leads). */
  async getVerifiedAtByMobiles(mobiles: string[]): Promise<Map<string, string[]>> {
    const unique = [...new Set(mobiles.map((m) => m.trim()).filter((m) => m.length === 10))];
    const out = new Map<string, string[]>();
    if (!unique.length) return out;

    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += 150) chunks.push(unique.slice(i, i + 150));
    for (let i = 0; i < chunks.length; i += 4) {
      const batch = chunks.slice(i, i + 4);
      const results = await Promise.all(
        batch.map((chunk) =>
          this.otpSessions
            .select('mobile_number, verified_at')
            .in('mobile_number', chunk)
            .eq('is_verified', true)
            .not('verified_at', 'is', null),
        ),
      );
      for (const { data, error } of results) {
        if (error) {
          if (process.env.NODE_ENV !== 'production') {
            console.error('OtpService.getVerifiedAtByMobiles', error);
          }
          continue;
        }
        for (const row of data ?? []) {
          const mobile = String((row as { mobile_number?: string }).mobile_number ?? '').trim();
          const at = String((row as { verified_at?: string | null }).verified_at ?? '').trim();
          if (!mobile || !at) continue;
          const list = out.get(mobile) ?? [];
          list.push(at);
          out.set(mobile, list);
        }
      }
    }
    return out;
  }

  /** CRM lead delete: drop OTP send/verify rows for this mobile. Does not touch WhatsApp. */
  async deleteSessionsForMobile(mobileNumber: string): Promise<void> {
    const mobile = mobileNumber.trim();
    if (!/^[6-9]\d{9}$/.test(mobile)) return;
    const { error } = await this.otpSessions.delete().eq('mobile_number', mobile);
    if (error) console.error('OtpService.deleteSessionsForMobile', error.message);
  }
}
