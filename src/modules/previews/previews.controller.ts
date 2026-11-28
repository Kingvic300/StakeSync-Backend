import { Controller, Get, NotFoundException, Query, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../../common/auth.js';
import { PreviewsService } from './previews.service.js';

const path = (p?: string) => (typeof p === 'string' && p.startsWith('/') && p.length <= 300 ? p : '/');

/** Link previews for shared pages. Read by the web app's preview function for chat and social bots. */
@Controller('previews')
export class PreviewsController {
  constructor(private readonly previews: PreviewsService) {}

  @Public()
  @Throttle({ default: { limit: 300, ttl: 60_000 } })
  @Get()
  async meta(@Query('path') p: string | undefined, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'public, max-age=300');
    return this.previews.meta(path(p));
  }

  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('image')
  async image(@Query('path') p: string | undefined, @Res() res: Response) {
    const img = await this.previews.cachedImage(path(p));
    if (!img) throw new NotFoundException();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
    res.send(img);
  }
}
