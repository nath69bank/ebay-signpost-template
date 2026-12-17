// Shared between the browser and the token route so both agree on what a
// valid source upload path looks like.

export const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
};

// Blob multipart parts must be >= 5 MiB (except the last) and a multipart
// upload tops out at 10,000 parts.
export const MIN_PART_SIZE = 16 * 1024 * 1024;
export const MAX_PARTS = 10_000;
export const MAX_SOURCE_BYTES = 200 * 1024 * 1024 * 1024; // 200 GB

// sources/<uuid>/<slug>.<ext>
export const SOURCE_PATH_RE =
  /^sources\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[a-z0-9]+(?:-[a-z0-9]+)*\.(mp4|m4v|mov|mkv|webm)$/;

export function slugify(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '');
  const slug = base
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'source';
}

export function extensionOf(filename: string): string | null {
  const m = /\.([a-z0-9]+)$/i.exec(filename);
  const ext = m?.[1].toLowerCase();
  return ext && ext in VIDEO_TYPES ? ext : null;
}

export function partSizeFor(bytes: number): number {
  const needed = Math.ceil(bytes / (MAX_PARTS - 1));
  const mib = 1024 * 1024;
  return Math.max(MIN_PART_SIZE, Math.ceil(needed / mib) * mib);
}
