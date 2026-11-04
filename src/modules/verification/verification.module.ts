import { Global, Module } from '@nestjs/common';
import { SteamAdapter, TodoistAdapter, TwitchAdapter, YoutubeAdapter } from './adapters/apps.adapters.js';
import { ChesscomAdapter, LichessAdapter } from './adapters/chess.adapter.js';
import { CodeforcesAdapter } from './adapters/codeforces.adapter.js';
import { DuolingoAdapter } from './adapters/duolingo.adapter.js';
import { GithubAdapter } from './adapters/github.adapter.js';
import { LeetcodeAdapter } from './adapters/leetcode.adapter.js';
import { CameraAdapter, CheckinAdapter, FriendsAdapter, HealthAdapter, PhotoAdapter, PostAdapter, ReadingAdapter } from './adapters/proof.adapters.js';
import { SolanaAdapter } from './adapters/solana.adapter.js';
import { WakatimeAdapter } from './adapters/wakatime.adapter.js';
import { IntegrationRequestsController, IntegrationRequestsService } from './integration-requests.js';
import { ProofsService } from './proofs.service.js';
import { ProviderHealthService } from './provider-health.service.js';
import { VerificationController } from './verification.controller.js';
import { VerificationService } from './verification.service.js';

@Global()
@Module({
  controllers: [VerificationController, IntegrationRequestsController],
  providers: [
    VerificationService,
    ProofsService,
    IntegrationRequestsService,
    ProviderHealthService,
    GithubAdapter,
    SolanaAdapter,
    LeetcodeAdapter,
    CodeforcesAdapter,
    WakatimeAdapter,
    DuolingoAdapter,
    ChesscomAdapter,
    LichessAdapter,
    CameraAdapter,
    HealthAdapter,
    PhotoAdapter,
    PostAdapter,
    FriendsAdapter,
    CheckinAdapter,
    YoutubeAdapter,
    TwitchAdapter,
    SteamAdapter,
    TodoistAdapter,
    ReadingAdapter,
  ],
  exports: [VerificationService, ProofsService, ProviderHealthService, IntegrationRequestsService],
})
export class VerificationModule {}
