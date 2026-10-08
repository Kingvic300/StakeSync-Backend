import { Controller } from '@nestjs/common';
import { RiskService } from './risk.service.js';

@Controller('risk')
export class RiskController {
  constructor(private readonly riskService: RiskService) {}
}
