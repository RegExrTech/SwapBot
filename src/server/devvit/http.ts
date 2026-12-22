/**
 * Outbound HTTP for the legacy importer. Needs `permissions.http` in devvit.json with
 * the domain of the server that hosts the import file.
 */

import type { HttpPort } from '../core/services';

/** The part of `fetch` used here, so tests can serve files from memory. */
export type Fetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

/**
 * Reads files with HTTP Range requests, so a large import file is downloaded a piece
 * at a time. A server that ignores the Range header sends the whole file; the piece
 * is then cut out of it, which still works but downloads the whole file every time.
 */
export function createHttpPort(fetchFn: Fetch = fetch): HttpPort {
  return {
    async getRange(url, start, end) {
      // Errors name the file without the query string, which may hold a signature.
      const file = url.split(/[?#]/, 1)[0];
      const response = await fetchFn(url, {
        // Byte ranges must refer to the file itself, not to a compressed copy of it.
        headers: { Range: `bytes=${start}-${end}`, 'Accept-Encoding': 'identity' },
      });
      // A range past the end of the file is refused with the file's size: "bytes */<size>".
      const pastEnd = response.status === 416 && /^bytes \*\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
      if (pastEnd) {
        return { bytes: new Uint8Array(0), totalBytes: Number(pastEnd[1]) };
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${file}`);
      }
      const body = new Uint8Array(await response.arrayBuffer());
      if (response.status !== 206) {
        return { bytes: body.subarray(start, end + 1), totalBytes: body.length };
      }
      // A partial response says which bytes it holds: "bytes <first>-<last>/<file size>".
      const contentRange = response.headers.get('content-range') ?? '';
      const match = /^bytes (\d+)-\d+\/(\d+)$/.exec(contentRange);
      if (!match || Number(match[1]) !== start) {
        throw new Error(`Unexpected Content-Range "${contentRange}" from ${file}`);
      }
      return { bytes: body, totalBytes: Number(match[2]) };
    },
  };
}
