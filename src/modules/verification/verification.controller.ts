import { Controller } from '@nestjs/common';
import { VerificationService } from './verification.service.js';

@Controller('verification')
export class VerificationController {
  constructor(private readonly verificationService: VerificationService) {}
}
