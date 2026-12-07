import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveCoverFromCache, COVER_FILE_REGEX } from './cover-cache.js';

export interface BookCoverImage {
  data: Buffer;
  mime: string;
}

/**
 * The book folder's cover file first, then the cover cache (kept for books whose folder is gone).
 * A remote `coverUrl` with nothing cached yields null: callers serving bytes can't proxy it.
 */
export async function readBookCover(
  book: { id: number; path: string | null; coverUrl: string | null },
  configPath: string,
): Promise<BookCoverImage | null> {
  if (book.path) {
    const entries = await readdir(book.path);
    const coverFile = entries.find(f => COVER_FILE_REGEX.test(f));
    if (coverFile) {
      const mime = coverFile.endsWith('.png') ? 'image/png'
        : coverFile.endsWith('.webp') ? 'image/webp'
        : 'image/jpeg';
      return { data: await readFile(join(book.path, coverFile)), mime };
    }
  }
  if (book.coverUrl) return serveCoverFromCache(book.id, configPath);
  return null;
}
