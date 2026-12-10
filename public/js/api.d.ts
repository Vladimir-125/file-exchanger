// Types for the parts of api.js that TypeScript tests import.

export class ApiError extends Error {
  constructor(status: number, code: string, message: string);
  status: number;
  code: string;
}

export function friendlyError(err: unknown): string;
