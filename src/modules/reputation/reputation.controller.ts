import { Controller } from '@nestjs/common';
import { ReputationService } from './reputation.service.js';

@Controller('reputation')
export class ReputationController {
  constructor(private readonly reputationService: ReputationService) {}
}
