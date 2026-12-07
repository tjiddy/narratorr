import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import cookie from '@fastify/cookie';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import authPlugin from '../../plugins/auth.js';
import type { AuthService } from '../../services/auth.service.js';
import type { Db } from '@db/index.js';
import { createMockDb, mockDbChain, inject } from '../../__tests__/helpers.js';
import { v1BookCoverRoutes } from './book-cover.js';

const configDir = mkdtempSync(join(tmpdir(), 'narratorr-v1-cover-config-'));
// A getter: the mock factory is hoisted above configDir's initialization.
vi.mock('../../config.js', () => ({ config: { authBypass: false, isDev: true, get configPath() { return configDir; } } }));

const BOOK_ID = 7;
const PUBLIC_ID = 'bk_cover7';
const URL = `/api/v1/books/${PUBLIC_ID}/cover`;
const keyHeaders = { 'x-api-key': 'valid-key' };

const authService = {
  validateApiKey: vi.fn().mockResolvedValue(true),
  getStatus: vi.fn().mockResolvedValue({ mode: 'forms', hasUser: true, localBypass: false }),
  hasUser: vi.fn().mockResolvedValue(true),
  verifyCredentials: vi.fn().mockResolvedValue(null),
  getSessionSecret: vi.fn().mockResolvedValue('secret'),
  verifySessionCookie: vi.fn().mockReturnValue(null),
  verifyStreamToken: vi.fn().mockReturnValue(null),
  createSessionCookie: vi.fn().mockReturnValue('cookie'),
} as unknown as AuthService;

describe('GET /api/v1/books/:publicId/cover', () => {
  let app: FastifyInstance;
  let bookService: { getById: Mock };
  let db: ReturnType<typeof createMockDb>;
  let bookPath: string;

  beforeEach(async () => {
    bookPath = mkdtempSync(join(tmpdir(), 'narratorr-v1-cover-book-'));
    bookService = { getById: vi.fn().mockResolvedValue({ id: BOOK_ID, path: bookPath, coverUrl: `/api/books/${BOOK_ID}/cover` }) };
    db = createMockDb();
    db.select.mockImplementation(() => mockDbChain([{ id: BOOK_ID }]));

    app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie);
    await app.register(authPlugin, { authService });
    await v1BookCoverRoutes(app, { bookService: bookService as never }, inject<Db>(db));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    rmSync(bookPath, { recursive: true, force: true });
    rmSync(join(configDir, 'covers'), { recursive: true, force: true });
  });

  it('serves the cover file from the book folder with its image type', async () => {
    await writeFile(join(bookPath, 'cover.png'), 'png-bytes');

    const res = await app.inject({ method: 'GET', url: URL, headers: keyHeaders });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).toBe('png-bytes');
    expect(bookService.getById).toHaveBeenCalledWith(BOOK_ID);
  });

  it('falls back to the cover cache when the book folder is gone', async () => {
    rmSync(bookPath, { recursive: true, force: true });
    await mkdir(join(configDir, 'covers', String(BOOK_ID)), { recursive: true });
    await writeFile(join(configDir, 'covers', String(BOOK_ID), 'cover.jpg'), 'cached-jpg');
    bookService.getById.mockResolvedValue({ id: BOOK_ID, path: null, coverUrl: `/api/books/${BOOK_ID}/cover` });

    const res = await app.inject({ method: 'GET', url: URL, headers: keyHeaders });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.body).toBe('cached-jpg');
  });

  it('is a v1 404 when the folder has no cover and nothing is cached', async () => {
    const res = await app.inject({ method: 'GET', url: URL, headers: keyHeaders });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'No cover image' } });
  });

  it('is a 404, not a 500, when the recorded book folder no longer exists', async () => {
    rmSync(bookPath, { recursive: true, force: true });

    const res = await app.inject({ method: 'GET', url: URL, headers: keyHeaders });

    expect(res.statusCode).toBe(404);
  });

  it('is a v1 404 for an unknown publicId', async () => {
    db.select.mockImplementation(() => mockDbChain([]));

    const res = await app.inject({ method: 'GET', url: URL, headers: keyHeaders });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Book not found' } });
    expect(bookService.getById).not.toHaveBeenCalled();
  });

  it('rejects a request without credentials', async () => {
    const res = await app.inject({ method: 'GET', url: URL });

    expect(res.statusCode).toBe(401);
  });
});
