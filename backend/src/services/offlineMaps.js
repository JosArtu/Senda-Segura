import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import { notFound } from '../http/errors.js';

export const REGION_PATTERN = /^[a-z0-9-]{1,40}$/;
// Plain file name (no path, no leading dot) that is also safe in Content-Disposition.
const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// Map packages live in <mapsDir>/<region>/manifest.json plus the package file it names:
//   { "version": "2026.11.1", "file": "la-primavera.pmtiles", "format": "pmtiles",
//     "publishedAt": "2026-11-20T00:00:00.000Z" }
// Size and SHA-256 are computed from the file so clients can verify a complete download.
// A missing or unreadable package is reported as unavailable, never as ready (FR-02).
export function createOfflineMaps({ mapsDir }) {
  const root = resolve(mapsDir);
  const cache = new Map();

  async function load(region) {
    if (!REGION_PATTERN.test(region)) throw notFound('El paquete de mapa no está disponible.');
    const dir = join(root, region);
    let manifest;
    try {
      manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    } catch {
      throw notFound('El paquete de mapa no está disponible.');
    }
    // The package must be a plain file name inside the region folder, never a path.
    if (
      typeof manifest.version !== 'string' ||
      typeof manifest.file !== 'string' ||
      !FILE_PATTERN.test(manifest.file) ||
      manifest.file === 'manifest.json'
    ) {
      throw notFound('El paquete de mapa no está disponible.');
    }
    const file = resolve(dir, manifest.file);
    if (!file.startsWith(dir + sep)) throw notFound('El paquete de mapa no está disponible.');
    let info;
    try {
      info = await stat(file);
    } catch {
      throw notFound('El paquete de mapa no está disponible.');
    }
    if (!info.isFile()) throw notFound('El paquete de mapa no está disponible.');

    const cacheKey = `${file}:${info.size}:${info.mtimeMs}`;
    let sha256 = cache.get(cacheKey);
    if (!sha256) {
      const hash = createHash('sha256');
      await new Promise((done, fail) => {
        createReadStream(file)
          .on('data', (chunk) => hash.update(chunk))
          .on('end', done)
          .on('error', fail);
      });
      sha256 = hash.digest('hex');
      cache.set(cacheKey, sha256);
    }
    return {
      file,
      manifest: {
        region,
        version: manifest.version,
        format: typeof manifest.format === 'string' ? manifest.format : 'unknown',
        publishedAt: typeof manifest.publishedAt === 'string' ? manifest.publishedAt : null,
        fileName: basename(file),
        sizeBytes: info.size,
        sha256,
        downloadPath: `/api/offline-maps/${region}/package/download`,
      },
    };
  }

  return { load };
}
