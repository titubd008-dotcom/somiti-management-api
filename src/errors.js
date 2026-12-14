export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function errorHandler(error, _request, response, _next) {
  if (error instanceof ApiError) {
    return response.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }

  if (error?.code === 11000) {
    return response.status(409).json({
      error: {
        code: 'DUPLICATE_RECORD',
        message: 'A record with this identifier already exists.',
      },
    });
  }

  if (error?.name === 'ValidationError' || error?.name === 'CastError') {
    return response.status(400).json({
      error: { code: 'INVALID_DATA', message: 'The submitted data is invalid.' },
    });
  }

  console.error('[api] request failed', error);
  return response.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' },
  });
}

