import { Module } from '@nestjs/common';
import { ChallengesModule } from '../challenges/challenges.module.js';
import { CommunityModule } from '../community/community.module.js';
import { OrgMessagesService } from './org-messages.service.js';
import { OrganizationsController } from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';

@Module({
  imports: [ChallengesModule, CommunityModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, OrgMessagesService],
  exports: [OrganizationsService],
})
export class OrganizationsModule {}
