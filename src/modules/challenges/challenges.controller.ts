import { Controller } from '@nestjs/common';
import { ChallengesService } from './challenges.service.js';

@Controller('challenges')
export class ChallengesController {
  constructor(private readonly challengesService: ChallengesService) {}
}
