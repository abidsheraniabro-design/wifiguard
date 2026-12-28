/**
 * Typed application errors. The HTTP layer maps `status` and `code` directly
 * into a JSON error envelope, so messages stay useful without leaking stacks.
 */
export class AppError extends Error {
  constructor(message, { status = 500, code = 'internal_error', details } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export class ValidationError extends AppError {
  constructor(message, details) {
    super(message, { status: 400, code: 'validation_error', details });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Your session has expired. Please sign in again.') {
    super(message, { status: 401, code: 'unauthorized' });
  }
}

export class RouterAuthError extends AppError {
  constructor(message) {
    super(message, { status: 401, code: 'router_auth_failed' });
  }
}

export class RouterPermissionError extends AppError {
  constructor(message) {
    super(message, { status: 403, code: 'router_permission_denied' });
  }
}

export class RouterUnreachableError extends AppError {
  constructor(message) {
    super(message, { status: 503, code: 'router_unreachable' });
  }
}

export class RouterError extends AppError {
  constructor(message, { code = 'router_error', details } = {}) {
    super(message, { status: 502, code, details });
  }
}

export class FirewallError extends AppError {
  constructor(message, details) {
    super(message, { status: 500, code: 'firewall_error', details });
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Not found') {
    super(message, { status: 404, code: 'not_found' });
  }
}

export class ConflictError extends AppError {
  constructor(message) {
    super(message, { status: 409, code: 'conflict' });
  }
}
