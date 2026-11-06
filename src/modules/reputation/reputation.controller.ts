import { Controller, Get, Param } from '@nestjs/common';
import { CurrentUser, OptionalAuth, type AuthUser } from '../../common/auth.js';
import { CacheService } from '../../core/cache.service.js';
import { ReputationService } from './reputation.service.js';

@Controller()
export class ReputationController {
  constructor(
    private readonly reputation: ReputationService,
    private readonly cache: CacheService,
  ) {}

  @OptionalAuth()
  @Get('leaderboards/people')
  people(@CurrentUser() user?: AuthUser) {
    // The signed-in view marks "you", so only the signed-out board is shared (for a minute).
    return user ? this.reputation.people(user.id) : this.cache.json('leaderboard:people', 60, () => this.reputation.people());
  }

  @OptionalAuth()
  @Get('leaderboards/orgs')
  orgs() {
    return this.cache.json('leaderboard:orgs', 60, () => this.reputation.organizations());
  }

  @Get('me/score')
  score(@CurrentUser() user: AuthUser) {
    return this.reputation.breakdown(user.id);
  }

  @OptionalAuth()
  @Get('users/:handle/achievements')
  achievements(@Param('handle') handle: string) {
    return this.reputation.achievementsFor(handle);
  }
}
