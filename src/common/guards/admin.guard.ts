import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { MSG } from '../constants/messages';
import { assertAdminUnlocked } from '../utils/admin-session';

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest();
    const role = user?.role;
    if (role === 'admin' || role === 'super_admin') {
      assertAdminUnlocked(user);
      return true;
    }
    throw new ForbiddenException(MSG.ADMIN.ACCESS_REQUIRED);
  }
}
