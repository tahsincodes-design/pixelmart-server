declare global {
  namespace Express {
    interface Request {
      requestId: string;
      principal?: import('../modules/auth/middleware.js').AuthenticatedPrincipal;
    }
  }
}

export {};
