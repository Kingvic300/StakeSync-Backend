import { Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { ConnectedSocket, MessageBody, type OnGatewayConnection, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { LogsService } from '../../core/logs/logs.service.js';
import { CommunityService } from './community.service.js';

/**
 * Live updates: chat in challenge rooms, notifications in a personal room. Connect to `/live` with
 * `auth: { token: <access token> }`, then emit `subscribe` with a challenge id.
 */
@WebSocketGateway({ namespace: '/live', cors: { origin: (process.env.CORS_ORIGINS ?? 'http://localhost:5173,http://localhost:5174').split(','), credentials: true } })
export class CommunityGateway implements OnGatewayConnection {
  private readonly log = new Logger('Live');
  @WebSocketServer() server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly community: CommunityService,
    private readonly logs: LogsService,
  ) {}

  async handleConnection(socket: Socket) {
    try {
      const token = (socket.handshake.auth as { token?: string })?.token;
      // Same algorithm pin as the REST guard.
      const p = await this.jwt.verifyAsync<{ sub: string }>(token ?? '', { algorithms: ['HS256'] });
      socket.data.userId = p.sub;
      await socket.join(`user:${p.sub}`);
    } catch (e) {
      // No token or an expired one is routine (the app reconnects after refreshing); a forged one is not.
      const token = (socket.handshake.auth as { token?: string })?.token;
      if (token && (e as Error)?.name !== 'TokenExpiredError') {
        this.logs.security('socket_auth_failed', 'Live connection with a forged or malformed access token', {
          ip: socket.handshake.address ?? null,
          userAgent: String(socket.handshake.headers['user-agent'] ?? '').slice(0, 300),
        });
      }
      socket.emit('error', { code: 'unauthorized', message: 'Please sign in again.' });
      socket.disconnect(true);
    }
  }

  @SubscribeMessage('subscribe')
  async subscribe(@ConnectedSocket() socket: Socket, @MessageBody() body: { challengeId: string }) {
    try {
      const { c } = await this.community.access(body.challengeId, socket.data.userId as string);
      await socket.join(`challenge:${c.id}`);
      socket.data.person ??= await this.community.chatPerson(socket.data.userId as string);
      return { ok: true, id: c.id };
    } catch {
      return { ok: false };
    }
  }

  @SubscribeMessage('unsubscribe')
  async unsubscribe(@ConnectedSocket() socket: Socket, @MessageBody() body: { challengeId: string }) {
    const id = await this.community.idFor(body.challengeId).catch(() => null);
    if (id) await socket.leave(`challenge:${id}`);
    return { ok: true };
  }

  /**
   * "Tolu is typing": sent by the app every few seconds while someone writes, passed to everyone
   * else in the room. Only sockets that subscribed (and so passed the chat access check) can send it.
   */
  @SubscribeMessage('typing')
  typing(@ConnectedSocket() socket: Socket, @MessageBody() body: { id?: string }) {
    const room = `challenge:${typeof body?.id === 'string' ? body.id : ''}`;
    if (!socket.rooms.has(room) || !socket.data.person) return { ok: false };
    socket.to(room).emit('typing', { id: body.id, person: socket.data.person });
    return { ok: true };
  }

  @OnEvent('community.live')
  relay(e: { room: string; event: string; payload: unknown }) {
    this.server?.to(e.room).emit(e.event, e.payload);
  }

  @OnEvent('notification.created')
  notify(e: { userId: string; notification: unknown }) {
    this.server?.to(`user:${e.userId}`).emit('notification', e.notification);
  }
}
