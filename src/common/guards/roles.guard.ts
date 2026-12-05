// src/common/guards/roles.guard.ts
import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { assertAdminUnlocked, isAdminRole } from '../utils/admin-session';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requiredRoles) {
      return true;
    }

    const { user } = context.switchToHttp().getRequest();
    const allowed = requiredRoles.some((role) => user?.role === role);
    // An admin let in by an admin role goes through the admin area's lock.
    if (allowed && isAdminRole(user?.role)) assertAdminUnlocked(user);
    return allowed;
  }
}
