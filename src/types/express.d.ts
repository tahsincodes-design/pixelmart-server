declare global {
  namespace Express {
    interface Request {
      requestId: string;
      principal?: import('../modules/auth/middleware.js').AuthenticatedPrincipal;
      validated?: import('../middleware/validate.js').ValidatedRequestData;
    }
  }
}

export {};
