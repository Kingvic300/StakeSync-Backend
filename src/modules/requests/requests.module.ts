import { Global, Module } from '@nestjs/common';
import { JoinRequestsController } from './join-requests.controller.js';
import { JoinRequestsService } from './join-requests.service.js';

/** Global so the challenge and org services can ask whether someone was let in. */
@Global()
@Module({
  controllers: [JoinRequestsController],
  providers: [JoinRequestsService],
  exports: [JoinRequestsService],
})
export class RequestsModule {}
