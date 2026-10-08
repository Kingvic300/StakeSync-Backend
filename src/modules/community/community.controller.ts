import { Controller } from '@nestjs/common';
import { CommunityService } from './community.service.js';

@Controller('community')
export class CommunityController {
  constructor(private readonly communityService: CommunityService) {}
}
