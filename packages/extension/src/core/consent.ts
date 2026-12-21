export interface OriginConsentRecord {
  origin: string;
  approved: boolean;
  updatedAt: number;
}

export type ConsentMap = Record<string, OriginConsentRecord>;

export function isAllowedWebOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeOrigin(origin: string): string | null {
  try {
    const parsed = new URL(origin);
    return parsed.origin === 'null' ? null : parsed.origin;
  } catch {
    return null;
  }
}

export function checkOriginDecision(map: ConsentMap, origin: string): 'approved' | 'denied' | 'unknown' {
  const norm = normalizeOrigin(origin);
  if (!norm || !isAllowedWebOrigin(norm)) return 'denied';
  const rec = map[norm];
  if (!rec) return 'unknown';
  return rec.approved ? 'approved' : 'denied';
}
