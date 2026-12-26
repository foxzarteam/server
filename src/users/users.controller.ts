import {
  Body,
  BadRequestException,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  StreamableFile,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { AdminCrmGuard, AdminOnlyGuard, AdminPanelGuard } from '../common/admin-crm.guard';
import type { AdminActor } from '../common/admin-actor';
import { requestRateLimitIp } from '../common/client-ip';
import { issuePartnerToken } from '../common/partner-session';
import { allowRateLimitedAction } from '../security/rate-limit';
import {
  clearMpinFailures,
  isMpinLocked,
  recordMpinFailure,
} from '../security/mpin-lockout';
import {
  AgentLoginDto,
  AdminCreateUserDto,
  AdminUpdateUserDto,
  SubmitPartnerKycDto,
} from './users.dto';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  private clientIp(req: Request): string | null {
    return requestRateLimitIp(req);
  }

  private withPartnerToken(user: Record<string, unknown>) {
    const id = String(user.id ?? '').trim();
    const mobile = String(user.mobile_number ?? '').trim();
    return {
      success: true as const,
      data: user,
      token: issuePartnerToken({ id, mobile }),
    };
  }

  /** Partner landing hero — public name for `/r/:code` only. */
  @Get('public/partner/:code')
  @HttpCode(HttpStatus.OK)
  async publicPartnerByCode(@Param('code') code: string, @Req() req: Request) {
    const ip = this.clientIp(req) ?? 'unknown';
    if (!allowRateLimitedAction(`partner-public:${ip}`, 60, 60_000)) {
      throw new BadRequestException('Too many requests. Try again shortly.');
    }
    const data = await this.usersService.getPublicPartnerByReferralCode(code);
    if (!data) throw new NotFoundException('Partner not found');
    return { success: true as const, data };
  }

  @Post('agent/login')
  @HttpCode(HttpStatus.OK)
  async agentLogin(@Body() dto: AgentLoginDto, @Req() req: Request) {
    const mobile = dto.mobileNumber.trim();
    if (!allowRateLimitedAction(`agent-login:${mobile}`, 5, 60_000)) {
      throw new BadRequestException('Too many attempts. Try again in a minute.');
    }
    const ip = this.clientIp(req);
    if (ip && !allowRateLimitedAction(`agent-login-ip:${ip}`, 5, 60_000)) {
      throw new BadRequestException('Too many attempts. Try again in a minute.');
    }

    const lock = isMpinLocked(mobile);
    if (lock.locked) {
      throw new UnauthorizedException(
        `Too many failed attempts. Try again in ${lock.retryAfterSec} seconds.`,
      );
    }

    const user = await this.usersService.loginAgent(mobile, dto.mpin);
    if (!user) {
      const after = recordMpinFailure(mobile);
      if (after.locked) {
        throw new UnauthorizedException(
          `Too many failed attempts. Try again in ${after.retryAfterSec} seconds.`,
        );
      }
      throw new UnauthorizedException('Invalid phone or PIN');
    }
    clearMpinFailures(mobile);
    return this.withPartnerToken(user);
  }

  @Post('agent/register')
  @HttpCode(HttpStatus.CREATED)
  async agentRegister(@Body() dto: AdminCreateUserDto, @Req() req: Request) {
    const ip = this.clientIp(req) ?? 'unknown';
    if (
      !allowRateLimitedAction(`agent-register:${dto.mobileNumber}`, 3, 60_000) ||
      !allowRateLimitedAction(`agent-register-ip:${ip}`, 8, 60_000)
    ) {
      throw new BadRequestException('Too many attempts. Try again in a minute.');
    }
    const result = await this.usersService.createForAdmin(dto);
    if (!result.ok) {
      if (result.duplicate) {
        throw new ConflictException(result.message || 'This phone number is already registered. Please log in.');
      }
      throw new BadRequestException(result.message);
    }
    return this.withPartnerToken(result.user);
  }

  @Get('agent/kyc-status')
  @UseGuards(AdminPanelGuard)
  @HttpCode(HttpStatus.OK)
  async agentKycStatus(@Req() req: Request & { adminActor?: AdminActor }) {
    const userId = String(req.adminActor?.sub ?? '').trim();
    if (!userId || String(req.adminActor?.role ?? '').toLowerCase() !== 'agent') {
      throw new UnauthorizedException('Unauthorized');
    }
    const data = await this.usersService.getKycStatus(userId);
    if (!data) throw new UnauthorizedException('Unauthorized');
    return { success: true, data };
  }

  @Post('agent/kyc')
  @UseGuards(AdminPanelGuard)
  @HttpCode(HttpStatus.OK)
  async agentSubmitKyc(
    @Req() req: Request & { adminActor?: AdminActor },
    @Body() dto: SubmitPartnerKycDto,
  ) {
    const userId = String(req.adminActor?.sub ?? '').trim();
    if (!userId || String(req.adminActor?.role ?? '').toLowerCase() !== 'agent') {
      throw new UnauthorizedException('Unauthorized');
    }
    const result = await this.usersService.submitPartnerKyc(userId, dto);
    if (!result.ok) throw new BadRequestException(result.error);
    return { success: true, data: { kyc_status: result.kyc_status } };
  }

  @Get('admin/all')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async getAllForAdmin() {
    const users = await this.usersService.getAll();
    return { success: true, data: users };
  }

  @Get('admin/:id/kyc')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async adminGetKyc(@Param('id') id: string) {
    const data = await this.usersService.getKycForAdmin(id);
    return { success: true, data };
  }

  @Get('admin/:id/kyc-file/:kind')
  @UseGuards(AdminCrmGuard)
  @Header('Cache-Control', 'private, max-age=60')
  async adminGetKycFile(
    @Param('id') id: string,
    @Param('kind') kind: string,
    @Query('i') i?: string,
  ) {
    const index = Number.parseInt(String(i ?? '0'), 10);
    const result = await this.usersService.getKycFile(id, kind, Number.isFinite(index) ? index : 0);
    if (!result.ok) throw new NotFoundException();
    return new StreamableFile(result.body, {
      type: result.contentType,
      disposition: `attachment; filename="${result.filename}"`,
    });
  }

  @Post('admin')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.CREATED)
  async createForAdmin(@Body() dto: AdminCreateUserDto) {
    const result = await this.usersService.createForAdmin(dto);
    if (!result.ok) {
      if (result.duplicate) {
        throw new ConflictException(result.message);
      }
      throw new BadRequestException(result.message);
    }
    return { success: true, data: result.user };
  }

  @Patch('admin/:id')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async updateForAdmin(@Param('id') id: string, @Body() dto: AdminUpdateUserDto) {
    const user = await this.usersService.updateById(id, dto);
    if (!user) {
      throw new NotFoundException('User not found or update failed');
    }
    return { success: true, data: user };
  }

  @Delete('admin/:id')
  @UseGuards(AdminCrmGuard, AdminOnlyGuard)
  @HttpCode(HttpStatus.OK)
  async deleteForAdmin(@Param('id') id: string) {
    const ok = await this.usersService.deleteById(id);
    if (!ok) {
      throw new NotFoundException('User not found or delete failed');
    }
    return { success: true };
  }
}
