import { useCallback, useEffect, useRef, useState } from "react";
import type { SensitiveField } from "@/components/DeployWizard";
import { gitApi } from "@/services/api";

export interface AiSensitiveTable {
  name: string;
  riskScore: number;
  columns: Array<{
    name: string;
    type: string;
    category: string;
    sensitivity: string;
    reason: string;
    confidence: number;
  }>;
}

export interface AiSensitiveResult {
  tables: AiSensitiveTable[];
  summary: {
    totalTables: number;
    highRiskTables: number;
    criticalFindings: string[];
  };
}

/*
  Raw session keys, not utils/sessionCache.ts: these entries predate it and hold
  a user-uploaded schema's findings, so switching format would silently discard
  what is on screen and ask for the file again.
*/
function readSessionJson<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeSessionJson(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* quota */ }
}

export interface SensitiveDataState {
  uploaded: SensitiveField[] | null;
  aiResult: AiSensitiveResult | null;
  onParsed: (data: SensitiveField[]) => void;
  onAiResult: (data: AiSensitiveResult) => void;
  onClear: () => void;
}

/**
 * The Sensitive Data tab's findings, cached per project for the tab's lifetime.
 *
 * `active` gates the server-side cache lookup: it posts to an AI route (empty
 * schema, projectId only — the backend answers from its cache), and it used to
 * run on every project page load for a tab most visits never open.
 */
export function useSensitiveData(projectId: string | undefined, active: boolean): SensitiveDataState {
  const cacheKey = projectId ? `sensitive:${projectId}` : null;

  const [uploaded, setUploaded] = useState<SensitiveField[] | null>(
    () => (cacheKey ? readSessionJson<SensitiveField[]>(cacheKey) : null),
  );
  const [aiResult, setAiResult] = useState<AiSensitiveResult | null>(
    () => (cacheKey ? readSessionJson<AiSensitiveResult>(`${cacheKey}:ai`) : null),
  );

  // The project surface survives a navigation from one project to another, and
  // these two held whatever the PREVIOUS project found — so project B showed
  // A's tables, A's columns and A's tab badge. Re-read from the cache whose key
  // actually matches the project on screen.
  const syncedCacheKeyRef = useRef(cacheKey);
  useEffect(() => {
    if (syncedCacheKeyRef.current === cacheKey) return;
    syncedCacheKeyRef.current = cacheKey;
    setUploaded(cacheKey ? readSessionJson<SensitiveField[]>(cacheKey) : null);
    setAiResult(cacheKey ? readSessionJson<AiSensitiveResult>(`${cacheKey}:ai`) : null);
  }, [cacheKey]);

  useEffect(() => {
    if (!active || aiResult || !projectId) return;
    let current = true;
    gitApi.analyzeSensitiveData("", projectId)
      .then((res) => {
        if (!current || !res.tables?.length) return;
        setAiResult(res);
        if (cacheKey) writeSessionJson(`${cacheKey}:ai`, res);
      })
      .catch(() => { /* no cache, that's fine */ });
    return () => { current = false; };
  }, [active, aiResult, projectId, cacheKey]);

  const onParsed = useCallback((data: SensitiveField[]) => {
    setUploaded(data);
    if (cacheKey) writeSessionJson(cacheKey, data);
  }, [cacheKey]);

  const onAiResult = useCallback((data: AiSensitiveResult) => {
    setAiResult(data);
    if (cacheKey) writeSessionJson(`${cacheKey}:ai`, data);
  }, [cacheKey]);

  const onClear = useCallback(() => {
    setUploaded(null);
    setAiResult(null);
    if (!cacheKey) return;
    try {
      sessionStorage.removeItem(cacheKey);
      sessionStorage.removeItem(`${cacheKey}:ai`);
    } catch { /* ignore */ }
  }, [cacheKey]);

  return { uploaded, aiResult, onParsed, onAiResult, onClear };
}
