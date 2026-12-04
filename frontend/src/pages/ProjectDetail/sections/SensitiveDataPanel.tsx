import { useCallback, useRef, useState } from "react";
import type { SensitiveField } from "@/components/DeployWizard";
import SensitivityBadge, { getSensitivityStyle } from "@/components/badges/SensitivityBadge";
import Spinner from "@/components/Spinner";
import { TabPanelHeader, tabPanelContentCls } from "@/components/TabPanelHeader";
import { gitApi } from "@/services/api";
import { parseSqlSchema } from "@/utils/sqlSensitivity";
import { CreditCardIcon, CircleHelpIcon, FileTextIcon, HeartPulseIcon, KeyRoundIcon, LockKeyholeIcon, MapPinIcon, SettingsIcon, UserIcon } from "lucide-react";
import type { AiSensitiveResult, SensitiveDataState } from "../hooks/useSensitiveData";
import { SEVERITY_TONES, riskBadgeCls, riskLevelFromScore } from "../utils/toneBadges";

// ─── Dropzone for SQL files ───

function SqlDropzone({ onParsed, onAiResult, projectId }: { onParsed: (data: SensitiveField[]) => void; onAiResult: (data: AiSensitiveResult) => void; projectId?: string }) {
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleFile = useCallback((file: File) => {
    setError(null);
    if (!file.name.endsWith(".sql")) {
      setError("Only .sql files are accepted");
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const text = e.target?.result as string;

      // Static parse as fallback
      const staticResults = parseSqlSchema(text);

      // AI analysis (primary)
      setAiLoading(true);
      gitApi.analyzeSensitiveData(text, projectId)
        .then((res) => {
          const fields: SensitiveField[] = [];
          for (const t of res.tables) {
            for (const c of t.columns) {
              if (c.sensitivity !== "low" && c.category !== "internal" && c.category !== "unknown") {
                const sens = c.sensitivity === "critical" ? "secret" : c.sensitivity === "high" ? "sensitive" : "personal";
                fields.push({ entity: t.name, field: c.name, sensitivity: sens as "personal" | "sensitive" | "secret", reason: c.reason });
              }
            }
          }

          if (res.tables.length > 0) {
            onAiResult(res);
            if (fields.length > 0) onParsed(fields);
          } else if (staticResults.length > 0) {
            onParsed(staticResults);
          } else {
            setError("No sensitive fields were detected in the schema.");
          }
        })
        .catch((err: unknown) => {
          console.error("[sensitive-ai]", err);
          // Fallback to static results
          if (staticResults.length > 0) {
            onParsed(staticResults);
          } else {
            setError("Scan failed and no sensitive fields were detected in the schema.");
          }
        })
        .finally(() => setAiLoading(false));
    };
    reader.onerror = () => setError("Failed to read file");
    reader.readAsText(file);
  }, [onParsed, onAiResult, projectId]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
  }, [handleFile]);

  return (
    <div>
      {/* A real button, not a div: this is the only way to start a sensitive-data
          scan, and as a div over a display:none input it was unreachable by
          keyboard and announced as nothing by a screen reader. */}
      <button
        type="button"
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={handleDrop}
        onClick={() => inputRef.current?.click()}
        className={`w-full border-2 border-dashed rounded-card p-10 text-center cursor-pointer transition-all ${
          dragOver
            ? "border-primary-500 bg-primary-500/10"
            : "border-border hover:border-primary-500/50 hover:bg-secondary-50/50"
        }`}
      >
        <FileTextIcon className="mx-auto mb-3 size-7 text-text-muted" aria-hidden />
        <p className="text-base font-medium text-text mb-1">Drop your schema.sql here</p>
        <p className="text-xs text-text-muted mb-3">or click to browse</p>
        <p className="text-xs text-text-muted">Accepts .sql files</p>
        <input
          ref={inputRef}
          type="file"
          accept=".sql"
          onChange={handleChange}
          className="sr-only"
          tabIndex={-1}
        />
      </button>
      {aiLoading && (
        <div className="flex items-center gap-2 mt-3 justify-center">
          <Spinner className="size-4" />
          <span className="text-xs text-text-muted">Pattern-based scanner is analyzing your schema…</span>
        </div>
      )}
      {error && (
        <p className="text-xs text-danger-ink mt-2 text-center">{error}</p>
      )}
    </div>
  );
}

// ─── AI Sensitive Data Tab ───

const CATEGORY_LABELS: Record<string, { icon: typeof KeyRoundIcon; label: string }> = {
  credentials: { icon: KeyRoundIcon, label: "Credentials" },
  personal_identifiable: { icon: UserIcon, label: "PII" },
  financial: { icon: CreditCardIcon, label: "Financial" },
  authentication: { icon: LockKeyholeIcon, label: "Auth" },
  health: { icon: HeartPulseIcon, label: "Health" },
  location: { icon: MapPinIcon, label: "Location" },
  internal: { icon: SettingsIcon, label: "Internal" },
  unknown: { icon: CircleHelpIcon, label: "Unknown" },
};

function AiSensitiveDataTab({ data }: { data: AiSensitiveResult }) {
  const [selectedTable, setSelectedTable] = useState(data.tables[0]?.name || "");
  const table = data.tables.find(t => t.name === selectedTable);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Summary */}
      {data.summary.criticalFindings.length > 0 && (
        <div className="mb-3 shrink-0 p-3 rounded-lg bg-danger-surface border border-danger-line">
          <p className="text-xs font-semibold text-danger-ink mb-1">Critical Findings</p>
          <ul className="space-y-0.5">
            {data.summary.criticalFindings.map((f, i) => (
              <li key={i} className="text-xs text-danger-ink">• {f}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex min-h-0 flex-col gap-3 md:h-0 md:flex-1 md:flex-row md:overflow-hidden">
        {/* Left nav — tables */}
        <div className="max-h-40 shrink-0 min-h-0 overflow-y-auto overscroll-contain scrollbar-hide border-b border-border pb-2 space-y-0.5 md:max-h-none md:self-stretch md:border-b-0 md:border-r md:pb-0 md:pr-3 md:w-48">
          {data.tables.map((t) => {
            const risk = riskLevelFromScore(t.riskScore);
            return (
              <button
                key={t.name}
                onClick={() => setSelectedTable(t.name)}
                className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs transition-colors flex items-center justify-between gap-1 ${
                  selectedTable === t.name
                    ? "bg-primary/10 text-foreground font-medium"
                    : "text-text-muted hover:text-foreground hover:bg-card/60"
                }`}
              >
                <span className="truncate">{t.name}</span>
                <span className={riskBadgeCls(risk)}>{t.riskScore}</span>
              </button>
            );
          })}
        </div>

        {/* Right — columns */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
          {table && (
            <div className="border border-border rounded-lg overflow-hidden">
              <div className="bg-secondary-50 px-3 py-1.5 border-b border-border flex items-center justify-between">
                <span className="text-xs font-semibold text-text">{table.name}</span>
                <div className="flex items-center gap-2">
                  <span className={riskBadgeCls(riskLevelFromScore(table.riskScore))}>
                    Risk: {table.riskScore}
                  </span>
                  <span className="text-xs text-text-muted">{table.columns.length} columns</span>
                </div>
              </div>
              <div className="divide-y divide-border">
                {table.columns.map((c, i) => {
                  const severity = c.sensitivity in SEVERITY_TONES ? c.sensitivity : "low";
                  return (
                    <div key={i} className="flex items-center px-3 py-1.5 gap-2">
                      <span className="text-xs font-mono text-text w-1/4 truncate">{c.name}</span>
                      <span className="text-xs text-text-muted w-16 truncate">{c.type}</span>
                      <span className={riskBadgeCls(severity)}>{c.sensitivity}</span>
                      <span className="text-xs text-text-muted inline-flex items-center gap-1">{(() => { const cat = CATEGORY_LABELS[c.category]; if (!cat) return c.category; const CatIcon = cat.icon; return <><CatIcon className="size-3" />{cat.label}</>; })()}</span>
                      <span className="text-xs text-text-muted flex-1 truncate text-right">{c.reason}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Sensitive Data Tab ───

function SensitiveDataTab({ data }: { data: SensitiveField[] }) {
  const grouped = data.reduce((acc, f) => {
    (acc[f.entity] = acc[f.entity] || []).push(f);
    return acc;
  }, {} as Record<string, SensitiveField[]>);

  const entities = Object.keys(grouped);
  const [selected, setSelected] = useState(entities[0] || "");

  const fields = grouped[selected] || [];

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-0 flex-col gap-3 md:h-0 md:flex-1 md:flex-row md:overflow-hidden">
        {/* Left nav */}
        <div className="max-h-40 shrink-0 min-h-0 overflow-y-auto overscroll-contain scrollbar-hide border-b border-border pb-2 space-y-0.5 md:max-h-none md:self-stretch md:border-b-0 md:border-r md:pb-0 md:pr-3 md:w-44">
          {entities.map((entity) => {
            const count = grouped[entity].length;
            const hasSecret = grouped[entity].some((f: { sensitivity: string; }) => f.sensitivity === "secret");
            const hasSensitive = grouped[entity].some((f: { sensitivity: string; }) => f.sensitivity === "sensitive");
            const topLevel = hasSecret ? "secret" : hasSensitive ? "sensitive" : "personal";
            const countStyle = getSensitivityStyle(topLevel);
            return (
              <button
                key={entity}
                onClick={() => setSelected(entity)}
                className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs transition-colors flex items-center justify-between gap-1 ${
                  selected === entity
                    ? "bg-primary/10 text-foreground font-medium"
                    : "text-text-muted hover:text-foreground hover:bg-card/60"
                }`}
              >
                <span className="truncate">{entity}</span>
                <span className={`text-xs px-1.5 py-0.5 rounded-sm shrink-0 font-semibold ${countStyle.bg} ${countStyle.text}`}>{count}</span>
              </button>
            );
          })}
        </div>

        {/* Right content */}
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
          {selected && (
            <div className="border border-border rounded-lg overflow-hidden">
              <div className="bg-secondary-50 px-3 py-1.5 border-b border-border flex items-center justify-between">
                <span className="text-xs font-semibold text-text">{selected}</span>
                <span className="text-xs text-text-muted">{fields.length} fields</span>
              </div>
              <div className="divide-y divide-border">
                {fields.map((f, i) => (
                    <div key={i} className="flex items-center px-3 py-1.5 gap-2">
                      <span className="text-xs font-mono text-text w-2/5 truncate">{f.field}</span>
                      <span className="text-xs text-text-muted flex-1 truncate">{f.reason}</span>
                      <SensitivityBadge level={f.sensitivity} />
                    </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The Sensitive Data tab panel: findings when there are any, the dropzone otherwise. */
export default function SensitiveDataPanel({
  state: { uploaded, aiResult, onParsed, onAiResult, onClear },
  projectId,
}: {
  state: SensitiveDataState;
  projectId?: string;
}) {
  const hasFindings = ((aiResult?.tables.length ?? 0) > 0) || (uploaded != null && uploaded.length > 0);

  return (
    <div className={tabPanelContentCls}>
      <TabPanelHeader
        title="Sensitive Data"
        description="Upload a SQL dump to detect sensitive columns and potential PII exposure."
      />
      {hasFindings ? (
        <div className="flex min-h-0 flex-1 flex-col gap-4">
          <div className="flex shrink-0 items-center justify-between">
            <div className="flex items-center gap-3">
              {aiResult && (
                <span className="text-xs text-text-muted">
                  {aiResult.summary.totalTables} tables · {aiResult.summary.highRiskTables} high risk
                </span>
              )}
              {!aiResult && uploaded && (
                <span className="text-xs text-text-muted">{uploaded.length} sensitive fields detected</span>
              )}
            </div>
            <button type="button" onClick={onClear} className="text-xs text-primary-500 hover:text-primary-400 transition-colors">
              Upload another file
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {aiResult && aiResult.tables.length > 0 ? (
              <AiSensitiveDataTab data={aiResult} />
            ) : uploaded ? (
              <SensitiveDataTab data={uploaded} />
            ) : null}
          </div>
        </div>
      ) : (
        <SqlDropzone onParsed={onParsed} onAiResult={onAiResult} projectId={projectId} />
      )}
    </div>
  );
}
