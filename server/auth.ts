import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { queryOne } from './db.js';
import {
  listSupabaseStaff,
  supabasePersistenceEnabled,
  syncSupabaseStaffToSqlite,
} from './supabaseStaffSync.js';

const JWT_SECRET = process.env.JWT_SECRET || 'crm-super-secret-production-key-2026';

/**
 * How long an instance may reuse the last Supabase staff-directory snapshot.
 *
 * Every authenticated request used to pull the whole staff table from
 * Supabase before proceeding. That round-trip sat on the critical path of
 * *every* call in the app — the dashboard, the bell, task creation — and under
 * pool contention it turned into a 17-30s stall that the platform then killed
 * with a 504. The directory changes when somebody is hired, fired, or made
 * inactive, none of which happens second to second.
 *
 * The signature check and the local account lookup still run on every request;
 * only this liveness confirmation is deferred, so a deactivated account loses
 * access within STAFF_CHECK_INTERVAL_MS rather than instantly.
 */
const STAFF_CHECK_INTERVAL_MS = 30_000;
let lastStaffCheckAt = 0;

export interface UserPayload {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'employee' | 'client';
}

declare global {
  namespace Express {
    interface Request {
      user?: UserPayload;
    }
  }
}

export function generateToken(user: UserPayload): string {
  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

export async function authenticateToken(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  let decoded: UserPayload;
  try {
    decoded = jwt.verify(token, JWT_SECRET) as UserPayload;
  } catch (err) {
    res.status(401).json({ error: 'Invalid or expired authentication session' });
    return;
  }

  try {
    if (
      supabasePersistenceEnabled() &&
      (decoded.role === 'admin' || decoded.role === 'employee') &&
      Date.now() - lastStaffCheckAt >= STAFF_CHECK_INTERVAL_MS
    ) {
      lastStaffCheckAt = Date.now();
      const remoteStaff = await listSupabaseStaff();
      const currentStaff = remoteStaff.find(
        (staff) =>
          staff.email.toLowerCase() === decoded.email.toLowerCase() &&
          staff.role === decoded.role
      );
      if (!currentStaff) {
        res.status(401).json({ error: 'Account is no longer active' });
        return;
      }
      syncSupabaseStaffToSqlite(remoteStaff);
    }
  } catch (error) {
    // Best-effort check: if Supabase cannot be reached (pool saturated, brief
    // outage) we still authenticate against the local account rather than
    // failing every request in the app with a 503. The token is signature
    // verified above, so this only skips the extra liveness confirmation.
    console.error(
      'Could not verify the staff account in Supabase; continuing with the local account:',
      error
    );
  }

  const currentUser = queryOne<UserPayload>(
    supabasePersistenceEnabled() &&
      (decoded.role === 'admin' || decoded.role === 'employee')
      ? 'SELECT id, email, name, role FROM users WHERE lower(email) = lower(?) AND role = ?'
      : 'SELECT id, email, name, role FROM users WHERE id = ?',
    supabasePersistenceEnabled() &&
      (decoded.role === 'admin' || decoded.role === 'employee')
      ? [decoded.email, decoded.role]
      : [decoded.id]
  );
  if (!currentUser) {
    res.status(401).json({ error: 'Account no longer exists' });
    return;
  }
  req.user = currentUser;
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== 'admin') {
    res.status(403).json({ error: 'Admin permission required' });
    return;
  }
  next();
}
