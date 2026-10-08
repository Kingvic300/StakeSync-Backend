import { Controller } from '@nestjs/common';
import { DisputesService } from './disputes.service.js';

@Controller('disputes')
export class DisputesController {
  constructor(private readonly disputesService: DisputesService) {}
}
