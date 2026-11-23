import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { IsString, Length, Matches, MaxLength } from 'class-validator';
import { Admin, CurrentUser, type AuthUser } from '../../common/auth.js';
import { PayoutsService } from './payouts.service.js';

class PrepareDto {
  @IsString()
  to: string;

  /** Decimal USDC, up to 7 places. */
  @Matches(/^\d{1,15}(\.\d{1,7})?$/, { message: 'Enter an amount like 125 or 125.5.' })
  amount: string;

  @IsString()
  @MaxLength(200)
  note: string;
}

class SubmitDto {
  @IsString()
  @Length(20, 20000, { message: 'Paste the signed transaction (the XDR text).' })
  signedXdr: string;
}

/** Owner payouts from the treasury: prepare an unsigned transaction, sign it outside the app, submit it. */
@Controller('admin/payouts')
export class PayoutsController {
  constructor(private readonly payouts: PayoutsService) {}

  @Admin('manage_payouts')
  @Get()
  list() {
    return this.payouts.list();
  }

  @Admin('manage_payouts')
  @Post()
  prepare(@CurrentUser() user: AuthUser, @Body() dto: PrepareDto) {
    return this.payouts.prepare(user.id, dto);
  }

  @Admin('manage_payouts')
  @Post(':id/submit')
  @HttpCode(200)
  submit(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: SubmitDto) {
    return this.payouts.submit(user.id, id, dto.signedXdr);
  }
}
