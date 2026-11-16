import type { FastifyInstance } from 'fastify';
import { parseFilename } from '../../core/parser/parseFilename.js';

export function registerParseRoutes(app: FastifyInstance): void {
  app.post<{ Body: { filename: string } }>(
    '/api/parse',
    {
      schema: {
        body: {
          type: 'object',
          required: ['filename'],
          properties: { filename: { type: 'string', minLength: 1, maxLength: 1024 } },
        },
      },
    },
    async (request) => parseFilename(request.body.filename),
  );
}
