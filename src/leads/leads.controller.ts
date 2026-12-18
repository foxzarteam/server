import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Delete,
  Query,
  Res,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  UseGuards,
  UseInterceptors,
  UploadedFiles,
  Req,
} from '@nestjs/common';
import type { Response } from 'express';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import type { AdminActor } from '../common/admin-actor';
import { isCrmAdminActor } from '../common/admin-actor';
import {
  AdminCrmGuard,
  AdminOnlyGuard,
  AdminPanelGuard,
  bindSignedActor,
} from '../common/admin-crm.guard';
import { sanitizePublicLead } from '../security/pan-crypto';
import { allowRateLimitedAction } from '../security/rate-limit';
import { attributionClientIp, requestClientIp, requestRateLimitIp } from '../common/client-ip';
import { throwLeadMutation } from './lead-http';
import {
  AdminCreateLeadDto,
  CreateLeadDto,
  RevealPanDto,
  UpdateLeadDto,
} from './leads.dto';
import { LeadsService } from './leads.service';
import {
  CODE_MOBILE_PAN_LIMIT_REACHED,
  CODE_PHONE_PRODUCT_BLOCKED,
  LeadRuleError,
  leadRuleField,
} from './mobile-pan-limit';
import {
  CODE_APPROVE_ADMIN_ONLY,
  MSG_APPROVE_ADMIN_ONLY,
} from '../wallet/wallet-sync';
import {
  isPanelApplyFileField,
  PANEL_APPLY_MAX_FILE_BYTES,
  PANEL_APPLY_MAX_FILES,
  type PanelApplyUpload,
} from './lead-panel-apply';
import { normalizeStoredCategory } from './lead-present';

@Controller('leads')
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  private throwLeadWriteFailure(message: string, code?: string): never {
    const body = {
      success: false,
      message,
      ...(code ? { code } : {}),
    };
    const conflict =
      code === CODE_MOBILE_PAN_LIMIT_REACHED ||
      code === CODE_PHONE_PRODUCT_BLOCKED ||
      message.toLowerCase().includes('already') ||
      message.toLowerCase().includes('cannot apply again');
    throw new HttpException(
      body,
      conflict ? HttpStatus.CONFLICT : HttpStatus.BAD_REQUEST,
    );
  }

  /**
   * Public apply: persist the lead on form submit (Verified = Yes, no OTP).
   * One mobile number can apply once per product. Approved can apply again. Rejected cannot.
   */
  @Post('apply')
  @HttpCode(HttpStatus.CREATED)
  async apply(
    @Body() dto: CreateLeadDto,
    @Req() req: Request,
  ) {
    const mobile = dto.mobileNumber?.trim() ?? '';
    const limitIp = requestRateLimitIp(req) || 'unknown';
    if (
      (mobile && !allowRateLimitedAction(`lead-apply:${mobile}`, 8, 60_000)) ||
      !allowRateLimitedAction(`lead-apply-ip:${limitIp}`, 20, 60_000)
    ) {
      throw new BadRequestException('Too many applications. Please try again in a minute.');
    }

    const result = await this.leadsService.applyLead(dto, {
      clientIp: requestClientIp(req, dto.clientIp),
    });
    if (!result.ok || !result.lead) {
      this.throwLeadWriteFailure(result.message || 'Failed to create lead', result.code);
    }
    return { success: true, data: sanitizePublicLead(result.lead) };
  }

  /**
   * Public multistep apply from partner share pages (`/r/CODE` → `/apply/:slug`).
   * Same document pack as panel apply; attribution via referralCode only (no panel login).
   */
  @Post('panel-apply')
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { fileSize: PANEL_APPLY_MAX_FILE_BYTES, files: PANEL_APPLY_MAX_FILES },
    }),
  )
  @HttpCode(HttpStatus.CREATED)
  async createPublicPanelApply(
    @UploadedFiles()
    uploaded: Array<{ fieldname: string; buffer: Buffer; originalname: string; mimetype: string; size: number }> = [],
    @Body() body: Record<string, string>,
    @Req() req: Request,
  ) {
    const mobile = String(body.mobileNumber ?? '').trim();
    const limitIp = requestRateLimitIp(req) || 'unknown';
    if (
      (mobile && !allowRateLimitedAction(`lead-panel-apply:${mobile}`, 6, 60_000)) ||
      !allowRateLimitedAction(`lead-panel-apply-ip:${limitIp}`, 12, 60_000)
    ) {
      throw new BadRequestException('Too many applications. Please try again in a minute.');
    }

    const resolved = await this.leadsService.resolvePublicPanelActor(body.referralCode);
    if (!resolved.ok) {
      return { success: false, message: resolved.message };
    }

    const category = normalizeStoredCategory(String(body.category ?? ''));
    if (!category) {
      return { success: false, message: 'Select a product category.' };
    }

    const num = (key: string): number | undefined => {
      const raw = String(body[key] ?? '').trim();
      if (!raw) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const bool = (key: string): boolean | undefined => {
      const raw = String(body[key] ?? '').trim().toLowerCase();
      if (raw === 'true' || raw === '1' || raw === 'yes') return true;
      if (raw === 'false' || raw === '0' || raw === 'no') return false;
      return undefined;
    };

    const dto = {
      pan: String(body.pan ?? '').trim().toUpperCase(),
      mobileNumber: String(body.mobileNumber ?? '').trim(),
      fullName: String(body.fullName ?? '').trim(),
      email: String(body.email ?? '').trim() || undefined,
      pincode: String(body.pincode ?? '').trim() || undefined,
      requiredAmount: num('requiredAmount'),
      category,
      insType: String(body.insType ?? '').trim() || undefined,
      netMonthlyIncome: num('netMonthlyIncome'),
      employmentType: String(body.employmentType ?? '').trim() || undefined,
      cibilBand: String(body.cibilBand ?? '').trim() || undefined,
      vehicleCategory: String(body.vehicleCategory ?? '').trim() || undefined,
      hasExistingEmi: bool('hasExistingEmi'),
      totalMonthlyEmi: num('totalMonthlyEmi'),
      creditCardKind: String(body.creditCardKind ?? '').trim() || undefined,
      fdAmount: num('fdAmount'),
      carDetails: String(body.carDetails ?? body.car_details ?? '').trim() || undefined,
      vehicleRc: String(body.vehicleRc ?? body.vehicle_rc ?? '').trim() || undefined,
      existingCarLoan: bool('existingCarLoan') ?? bool('existing_car_loan'),
      status: 'pending',
    } as AdminCreateLeadDto;

    const files: PanelApplyUpload[] = [];
    for (const file of uploaded ?? []) {
      const field = String(file.fieldname ?? '').trim();
      if (!isPanelApplyFileField(field)) continue;
      files.push({
        field,
        buffer: file.buffer,
        originalname: file.originalname || 'file',
        mimetype: file.mimetype || 'application/octet-stream',
        size: file.size,
      });
    }

    const result = await this.leadsService.createPanelApplication({
      dto,
      body: {
        ...body,
        referralCode: resolved.referralCode,
        apply_channel: 'partner_web',
      },
      files,
      actor: resolved.actor,
      clientIp: attributionClientIp(req, body.clientIp),
    });

    if (!result.ok) {
      return {
        success: false,
        field: result.field,
        message: result.message,
        code: result.code,
      };
    }

    return { success: true, data: sanitizePublicLead(result.lead) };
  }

  @Get('admin/all')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async getAllForAdmin() {
    const leads = await this.leadsService.getAll();
    return { success: true, data: leads };
  }

  /** Full lead sheet for admin/staff. PAN is decrypted here, never on the website. */
  @Get('admin/export')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async exportForAdmin(@Req() req: Request & { adminActor?: AdminActor }) {
    const actor = req.adminActor;
    if (!actor || !isCrmAdminActor(actor)) {
      throw new UnauthorizedException('Unauthorized');
    }

    const rateKey = `lead-export:${actor.email || actor.sub}`;
    if (!allowRateLimitedAction(rateKey, 5, 60_000)) {
      throw new BadRequestException('Too many exports. Try again in a minute.');
    }

    const userAgent = req.headers['user-agent'];
    const result = await this.leadsService.exportAllForAdmin({
      adminId: actor.sub,
      adminEmail: actor.email,
      adminRole: actor.role,
      ipAddress: requestClientIp(req) ?? undefined,
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 300) : undefined,
    });
    if (!result.ok) {
      throw new BadRequestException(result.message);
    }
    return { success: true, data: result.rows };
  }

  @Get('admin/by-agent/:agentId')
  @HttpCode(HttpStatus.OK)
  async getByAgentForAdmin(
    @Param('agentId') agentId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    bindSignedActor({ headers }, (actor) =>
      isCrmAdminActor(actor) ||
      (actor?.role === 'agent' && actor.sub === agentId.trim()),
    );

    const leads = await this.leadsService.getByAgentId(agentId);
    // Masked PAN only (ABCDE****F). Never strip the field — partners need it in view.
    return { success: true, data: leads };
  }

  /** Multi-step product apply (admin/partner): leads + lead_details.form_data + file_data. */
  @Post('admin/apply')
  @UseGuards(AdminPanelGuard)
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { fileSize: PANEL_APPLY_MAX_FILE_BYTES, files: PANEL_APPLY_MAX_FILES },
    }),
  )
  @HttpCode(HttpStatus.CREATED)
  async createPanelApply(
    @UploadedFiles()
    uploaded: Array<{ fieldname: string; buffer: Buffer; originalname: string; mimetype: string; size: number }> = [],
    @Body() body: Record<string, string>,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    const userId = String(actor?.sub ?? '').trim();
    if (!userId) throw new UnauthorizedException('Unauthorized');

    const category = normalizeStoredCategory(String(body.category ?? ''));
    if (!category) {
      return { success: false, message: 'Select a product category.' };
    }

    const num = (key: string): number | undefined => {
      const raw = String(body[key] ?? '').trim();
      if (!raw) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const bool = (key: string): boolean | undefined => {
      const raw = String(body[key] ?? '').trim().toLowerCase();
      if (raw === 'true' || raw === '1' || raw === 'yes') return true;
      if (raw === 'false' || raw === '0' || raw === 'no') return false;
      return undefined;
    };

    const dto = {
      pan: String(body.pan ?? '').trim().toUpperCase(),
      mobileNumber: String(body.mobileNumber ?? '').trim(),
      fullName: String(body.fullName ?? '').trim(),
      email: String(body.email ?? '').trim() || undefined,
      pincode: String(body.pincode ?? '').trim() || undefined,
      requiredAmount: num('requiredAmount'),
      category,
      insType: String(body.insType ?? '').trim() || undefined,
      netMonthlyIncome: num('netMonthlyIncome'),
      employmentType: String(body.employmentType ?? '').trim() || undefined,
      cibilBand: String(body.cibilBand ?? '').trim() || undefined,
      vehicleCategory: String(body.vehicleCategory ?? '').trim() || undefined,
      hasExistingEmi: bool('hasExistingEmi'),
      totalMonthlyEmi: num('totalMonthlyEmi'),
      creditCardKind: String(body.creditCardKind ?? '').trim() || undefined,
      fdAmount: num('fdAmount'),
      carDetails: String(body.carDetails ?? body.car_details ?? '').trim() || undefined,
      vehicleRc: String(body.vehicleRc ?? body.vehicle_rc ?? '').trim() || undefined,
      existingCarLoan: bool('existingCarLoan') ?? bool('existing_car_loan'),
      status: 'pending',
    } as AdminCreateLeadDto;

    const files: PanelApplyUpload[] = [];
    for (const file of uploaded ?? []) {
      const field = String(file.fieldname ?? '').trim();
      if (!isPanelApplyFileField(field)) continue;
      files.push({
        field,
        buffer: file.buffer,
        originalname: file.originalname || 'file',
        mimetype: file.mimetype || 'application/octet-stream',
        size: file.size,
      });
    }

    const result = await this.leadsService.createPanelApplication({
      dto,
      body: { ...body },
      files,
      actor: {
        userId,
        role: String(actor?.role ?? ''),
        email: String(actor?.email ?? ''),
      },
      // Body/header from Next BFF only — never Nest↔AWS socket IP.
      clientIp: attributionClientIp(req, body.clientIp),
    });

    if (!result.ok) {
      return {
        success: false,
        field: result.field,
        message: result.message,
        code: result.code,
      };
    }

    return { success: true, data: result.lead };
  }

  /** Always insert a new lead (admin CRM / partner panel). Does not upsert by mobile. */
  @Post('admin')
  @UseGuards(AdminPanelGuard)
  @HttpCode(HttpStatus.CREATED)
  async createForAdmin(
    @Body() dto: AdminCreateLeadDto,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    const isAgent = String(actor?.role ?? '').toLowerCase() === 'agent';
    const ready = await this.leadsService.validateAdminCreate(dto);
    if (!ready.ok) {
      return {
        success: false,
        field: ready.field,
        message: ready.message,
        code: ready.code,
      };
    }

    const actorRole = String(actor?.role ?? '').toLowerCase();
    if (
      !isAgent &&
      String(dto.status ?? '').trim().toLowerCase() === 'approved' &&
      actorRole !== 'admin'
    ) {
      throw new HttpException(
        {
          success: false,
          message: MSG_APPROVE_ADMIN_ONLY,
          code: CODE_APPROVE_ADMIN_ONLY,
        },
        HttpStatus.FORBIDDEN,
      );
    }

    let created: Record<string, unknown> | null;
    try {
      created = await this.leadsService.create(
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
        {
          agentId: isAgent && actor?.sub ? actor.sub : undefined,
          clientIp: attributionClientIp(req, dto.clientIp),
        },
      );
    } catch (err) {
      if (err instanceof LeadRuleError) {
        return {
          success: false,
          field: leadRuleField(err),
          message: err.message,
          code: err.code,
        };
      }
      throw err;
    }

    if (!created?.id) {
      return {
        success: false,
        message: 'Failed to create lead. Check PAN / mobile and try again.',
      };
    }

    let lead = created;
    const patch: {
      status?: string;
      notes?: string;
      agentId?: string;
    } = {};

    if (isAgent && actor?.sub) {
      // Partner manual lead: always attributed to them, always pending.
      patch.agentId = actor.sub;
    }
    // New panel leads always start pending. Only an admin can change status later.
    patch.status = 'pending';
    if (!isAgent && dto.notes !== undefined) patch.notes = dto.notes;

    if (Object.keys(patch).length > 0) {
      try {
        const updated = await this.leadsService.updateById(
          String(created.id),
          patch,
          actor,
        );
        if (updated) lead = updated;
      } catch (err) {
        throwLeadMutation(err);
      }
    }

    return { success: true, data: { ...lead, otp_verified: true } };
  }

  @Patch('admin/:id')
  @UseGuards(AdminPanelGuard)
  @HttpCode(HttpStatus.OK)
  async updateForAdmin(
    @Param('id') id: string,
    @Body() dto: UpdateLeadDto,
    @Req() req: { adminActor?: AdminActor },
  ) {
    try {
      const actorRole = String(req.adminActor?.role ?? '').toLowerCase();
      const staffStatus = String(dto.status ?? '').trim().toLowerCase();
      let patch: UpdateLeadDto;
      if (actorRole === 'admin') {
        patch = dto;
      } else if (actorRole === 'agent') {
        // Partners may edit field data on their own leads only — never status/commission.
        patch = {
          ...dto,
          status: undefined,
          commissionType: undefined,
          commissionValue: undefined,
          agentId: undefined,
        };
      } else {
        patch = {
          ...dto,
          status: !staffStatus || staffStatus === 'approved' ? undefined : dto.status,
          commissionType: undefined,
          commissionValue: undefined,
          agentId: undefined,
        };
      }
      const lead = await this.leadsService.updateById(id, patch, req.adminActor);
      if (!lead) {
        throw new NotFoundException('Lead not found or update failed');
      }
      return { success: true, data: lead };
    } catch (err) {
      if (err instanceof NotFoundException || err instanceof ForbiddenException) throw err;
      throwLeadMutation(err);
    }
  }

  /** Replace/upload panel-apply documents (merge into existing file_data). */
  @Post('admin/:id/documents')
  @UseGuards(AdminPanelGuard)
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { fileSize: PANEL_APPLY_MAX_FILE_BYTES, files: PANEL_APPLY_MAX_FILES },
    }),
  )
  @HttpCode(HttpStatus.OK)
  async replaceLeadDocuments(
    @Param('id') id: string,
    @UploadedFiles()
    uploaded: Array<{ fieldname: string; buffer: Buffer; originalname: string; mimetype: string; size: number }> = [],
    @Body() body: Record<string, string>,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    const userId = String(actor?.sub ?? '').trim();
    if (!userId) throw new UnauthorizedException('Unauthorized');

    const files: PanelApplyUpload[] = [];
    for (const file of uploaded ?? []) {
      const field = String(file.fieldname ?? '').trim();
      if (!isPanelApplyFileField(field)) continue;
      files.push({
        field,
        buffer: file.buffer,
        originalname: file.originalname || 'file',
        mimetype: file.mimetype || 'application/octet-stream',
        size: file.size,
      });
    }
    if (!files.length) {
      throw new BadRequestException('Select at least one document to upload.');
    }

    const result = await this.leadsService.replaceLeadDocuments({
      leadId: id,
      files,
      body: { ...body },
      actor: {
        userId,
        role: String(actor?.role ?? ''),
        email: String(actor?.email ?? ''),
      },
    });
    if (!result.ok) {
      if (result.status === 403) throw new ForbiddenException(result.message);
      if (result.status === 404) throw new NotFoundException(result.message);
      throw new BadRequestException(result.message);
    }
    return { success: true, documents: result.documents };
  }

  /**
   * Reveal full PAN for a lead. Actor identity comes from signed x-admin-actor
   * (AdminCrmGuard), never from the request body.
   */
  /** Download a panel-apply document (admin/staff any lead; partner only own leads). */
  @Get('admin/:id/documents')
  @UseGuards(AdminPanelGuard)
  async downloadLeadDocument(
    @Param('id') id: string,
    @Query('field') field: string,
    @Query('index') indexRaw: string,
    @Req() req: Request & { adminActor?: AdminActor },
    @Res() res: Response,
  ) {
    const actor = req.adminActor;
    if (!actor?.sub) throw new UnauthorizedException('Unauthorized');
    const index = Number(indexRaw);
    if (!String(field ?? '').trim() || !Number.isInteger(index) || index < 0) {
      throw new BadRequestException('Invalid document request');
    }

    const result = await this.leadsService.getLeadDocumentFile({
      leadId: id,
      field: String(field).trim(),
      index,
      actor: { sub: actor.sub, role: String(actor.role ?? '') },
    });
    if (!result.ok) {
      if (result.status === 403) throw new ForbiddenException(result.message);
      throw new NotFoundException(result.message);
    }

    const safeName = result.filename.replace(/[^\w.\-()+ ]+/g, '_').slice(0, 120) || 'file';
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.body);
  }

  @Post('admin/:id/pan/reveal')
  @UseGuards(AdminCrmGuard)
  @HttpCode(HttpStatus.OK)
  async revealPanForAdmin(
    @Param('id') id: string,
    @Body() dto: RevealPanDto,
    @Req() req: Request & { adminActor?: AdminActor },
  ) {
    const actor = req.adminActor;
    if (!actor) {
      throw new UnauthorizedException('Unauthorized');
    }

    const rateKey = `pan-reveal:${actor.email || actor.sub}`;
    if (!allowRateLimitedAction(rateKey, 10, 60_000)) {
      throw new BadRequestException('Too many PAN reveals. Try again in a minute.');
    }

    const userAgent = req.headers['user-agent'];
    const result = await this.leadsService.revealPan(id, {
      adminId: actor.sub,
      adminEmail: actor.email,
      adminRole: actor.role,
      ipAddress: requestClientIp(req) ?? undefined,
      userAgent: typeof userAgent === 'string' ? userAgent.slice(0, 300) : undefined,
      reason: dto.reason ?? 'admin_panel_reveal',
    });

    if (!result.ok) {
      throw new NotFoundException(result.message);
    }

    return {
      success: true,
      pan: result.pan,
      masked: result.masked,
      revealedAt: new Date().toISOString(),
    };
  }

  @Delete('admin/:id')
  @UseGuards(AdminCrmGuard, AdminOnlyGuard)
  @HttpCode(HttpStatus.OK)
  async deleteForAdmin(@Param('id') id: string) {
    try {
      const ok = await this.leadsService.deleteById(id);
      if (!ok) {
        throw new NotFoundException('Lead not found or delete failed');
      }
      return { success: true };
    } catch (err) {
      if (err instanceof NotFoundException) throw err;
      throwLeadMutation(err);
    }
  }
}
