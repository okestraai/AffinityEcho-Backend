// src/auth/guards/jwt-auth.guard.ts
import {
  Injectable,
  ExecutionContext,
  UnauthorizedException,
  HttpException,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  canActivate(context: ExecutionContext) {
    return super.canActivate(context);
  }

  handleRequest(err: any, user: any, info: any) {
    // Keep the strategy's own answer (503, suspended, deleted) instead of a generic 401.
    if (err instanceof HttpException) throw err;
    if (err || !user) {
      throw new UnauthorizedException('Invalid token');
    }

    return user;
  }
}
