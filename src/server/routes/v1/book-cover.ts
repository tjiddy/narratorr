import type { FastifyInstance } from 'fastify';
import type { Db } from '@db/index.js';
import { books } from '@db/schema.js';
import { v1PublicIdParamSchema, type V1PublicIdParam } from '@shared/schemas/v1/common.js';
import type { BookService } from '../../services/book.service.js';
import { readBookCover } from '../../utils/book-cover.js';
import { resolveByPublicId } from '../../utils/public-id.js';
import { config } from '../../config.js';
import { V1NotFoundError, v1ErrorHandler } from './_helpers.js';

export interface V1BookCoverRouteDeps {
  bookService: BookService;
}

// Raw image bytes, so no response schema. A book with only a remote cover is a 404 here too:
// API consumers can't see coverUrl, and narratorr doesn't proxy third-party hosts.
export async function v1BookCoverRoutes(app: FastifyInstance, deps: V1BookCoverRouteDeps, db: Db): Promise<void> {
  await app.register(
    async (v1) => {
      v1.setErrorHandler(v1ErrorHandler);

      v1.get<{ Params: V1PublicIdParam }>(
        '/books/:publicId/cover',
        { schema: { params: v1PublicIdParamSchema } },
        async (request, reply) => {
          const rowid = await resolveByPublicId(db, books, request.params.publicId);
          const book = rowid === null ? null : await deps.bookService.getById(rowid);
          if (!book) throw new V1NotFoundError('Book not found');

          // A vanished book folder is a missing cover, not a server error.
          const cover = await readBookCover(book, config.configPath).catch(() => null);
          if (!cover) throw new V1NotFoundError('No cover image');

          return reply
            .header('Content-Type', cover.mime)
            .header('Cache-Control', 'private, max-age=86400')
            .header('X-Content-Type-Options', 'nosniff')
            .send(cover.data);
        },
      );
    },
    { prefix: '/api/v1' },
  );
}
