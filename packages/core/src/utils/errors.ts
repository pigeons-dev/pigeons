export class AppError extends Error {
  constructor(
    public readonly type: string,
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 400,
  ) {
    super(message)
    this.name = 'AppError'
  }
}

export class ValidationError extends AppError {
  constructor(message: string, code: string = 'validation_error') {
    super('validation_error', message, code, 400)
  }
}

export class AuthError extends AppError {
  constructor(message: string = 'Invalid or missing API key') {
    super('authentication_error', message, 'unauthorized', 401)
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string = 'This API key is not allowed to do that', code: string = 'forbidden') {
    super('permission_error', message, code, 403)
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string, id: string, why?: string) {
    super('not_found', `${resource} '${id}' not found${why ? `. ${why}` : ''}`, 'not_found', 404)
  }
}

export class RateLimitError extends AppError {
  constructor() {
    super('rate_limit_error', 'Rate limit exceeded', 'rate_limited', 429)
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code: string = 'conflict') {
    super('conflict', message, code, 409)
  }
}

/** The request is well formed, but the current state does not allow it. */
export class UnprocessableError extends AppError {
  constructor(message: string, code: string) {
    super('validation_error', message, code, 422)
  }
}
