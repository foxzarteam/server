import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { requestRateLimitIp } from '../common/client-ip';
import { allowRateLimitedAction } from '../security/rate-limit';
import { SendOtpDto, VerifyFirebaseOtpDto } from './otp.dto';

const OTP_DISABLED = 'OTP is disabled. Submit the form without OTP.';

@Controller('otp')
export class OtpController {
  /** Kept for BFF/app contract. Firebase OTP SMS is off. */
  @Post('request-send')
  @HttpCode(HttpStatus.OK)
  requestSend(@Body() _dto: SendOtpDto, @Req() req: Request) {
    this.throttle(req);
    return { success: false, message: OTP_DISABLED, remainingSends: 0 };
  }

  @Post('verify-firebase')
  @HttpCode(HttpStatus.OK)
  verifyFirebase(@Body() _dto: VerifyFirebaseOtpDto, @Req() req: Request) {
    this.throttle(req);
    return { success: false, message: OTP_DISABLED };
  }

  private throttle(req: Request): void {
    const ip = requestRateLimitIp(req) || 'unknown';
    if (!allowRateLimitedAction(`otp-disabled:${ip}`, 20, 60_000)) {
      throw new BadRequestException('Too many attempts. Try again in a minute.');
    }
  }
}
