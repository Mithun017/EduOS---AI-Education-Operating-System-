import React, { useMemo, useState } from 'react';
import { Activity, BarChart3, CheckCircle2, Database, RefreshCw, Wifi, WifiOff } from 'lucide-react';
import type { AdminApiConfig, AdminMonitoringSnapshot, TestApiProviderResult } from '../../lib/api';

interface ApiUsageAndConnectivityPanelProps {
  apiConfig: AdminApiConfig | null;
  monitoring: AdminMonitoringSnapshot | null;
  liveStatuses: Record<string, TestApiProviderResult>;
  isCheckingStatus: boolean;
  onRefreshLiveStatus: () => void;
}

const formatBytes = (bytes?: number | null): string => {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '0 B';
  let val = Number(bytes);
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${idx === 0 ? Math.round(val) : val.toFixed(2)} ${units[idx]}`;
};

const RingGauge: React.FC<{ percent: number; colorClass: string; label: string }> = ({
  percent,
  colorClass,
  label,
}) => {
  const clamped = Math.max(0, Math.min(100, percent));
  const r = 20;
  const circ = 2 * Math.PI * r;
  const dashOffset = circ - (clamped / 100) * circ;

  return (
    <div className="relative w-12 h-12 shrink-0 flex items-center justify-center">
      <svg viewBox="0 0 48 48" className="w-12 h-12 -rotate-90">
        <circle
          cx="24"
          cy="24"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="4.5"
          className="text-[var(--border-subtle)] opacity-50"
        />
        <circle
          cx="24"
          cy="24"
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth="4.5"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={dashOffset}
          className={`${colorClass} transition-all duration-500`}
        />
      </svg>
      <span className="absolute text-[9px] font-mono font-bold text-[var(--text-primary)]">{label}</span>
    </div>
  );
};

export const ApiUsageAndConnectivityPanel: React.FC<ApiUsageAndConnectivityPanelProps> = ({
  apiConfig,
  monitoring,
  liveStatuses,
  isCheckingStatus,
  onRefreshLiveStatus,
}) => {
  const [chartMetric, setChartMetric] = useState<'tokens' | 'calls' | 'latency'>('tokens');

  const statusChips = useMemo(
    () => [
      { id: 'nvidia_nim', label: 'NVIDIA NIM', configured: !!apiConfig?.providers.find((p) => p.id === 'nvidia_nim')?.is_set },
      { id: 'google_gemini', label: 'Gemini', configured: !!apiConfig?.providers.find((p) => p.id === 'google_gemini')?.is_set },
      { id: 'groq', label: 'Groq', configured: !!apiConfig?.providers.find((p) => p.id === 'groq')?.is_set },
      { id: 'tavily', label: 'Tavily', configured: !!apiConfig?.providers.find((p) => p.id === 'tavily')?.is_set },
      {
        id: 'cloudinary',
        label: 'Cloudinary',
        configured: !!(apiConfig?.cloudinary.cloud_name && apiConfig?.cloudinary.api_key_set),
      },
      { id: 'redis', label: 'Redis', configured: !!apiConfig?.redis?.is_set },
      { id: 'database', label: 'Supabase DB', configured: true },
    ],
    [apiConfig]
  );

  const onlineCount = statusChips.filter((c) => liveStatuses[c.id]?.status === 'ok').length;

  const providerChartRows = useMemo(() => {
    const provs = monitoring?.providers || [];
    const nameToStatusId: Record<string, string> = {
      nvidia_nim: 'nvidia_nim',
      'nvidia nim': 'nvidia_nim',
      google_gemini: 'google_gemini',
      'google gemini': 'google_gemini',
      groq: 'groq',
    };
    const values = provs.map((p) => {
      if (chartMetric === 'calls') return p.message_count || 0;
      if (chartMetric === 'latency') return Math.round(p.avg_latency_ms || 0);
      return p.tokens_used || 0;
    });
    const maxVal = Math.max(1, ...values);

    return provs.map((p) => {
      const val =
        chartMetric === 'calls'
          ? p.message_count || 0
          : chartMetric === 'latency'
            ? Math.round(p.avg_latency_ms || 0)
            : p.tokens_used || 0;
      const pct = Math.round((val / maxVal) * 100);
      const statusId = nameToStatusId[p.name.toLowerCase()];
      const live = statusId ? liveStatuses[statusId] : undefined;
      return {
        name: p.name,
        priority: p.priority,
        calls: p.message_count || 0,
        tokens: p.tokens_used || 0,
        latency: Math.round(p.avg_latency_ms || 0),
        val,
        pct,
        liveStatus: live?.status,
        liveLatency: live?.latency_ms,
        configured: p.configured,
      };
    });
  }, [monitoring?.providers, chartMetric, liveStatuses]);

  const totalCalls = monitoring?.summary?.total_ai_calls ?? providerChartRows.reduce((acc, r) => acc + r.calls, 0);
  const totalTokens = monitoring?.summary?.total_tokens_used ?? providerChartRows.reduce((acc, r) => acc + r.tokens, 0);

  const redisStatus = liveStatuses.redis;
  const redisMetrics = redisStatus?.metrics || {};
  const redisUsedBytes = Number(redisMetrics.used_memory_bytes ?? 0);
  const redisMaxBytes = Number(redisMetrics.max_memory_bytes ?? 0);
  const redisPct = redisMaxBytes > 0 ? Math.min(100, (redisUsedBytes / redisMaxBytes) * 100) : 0;

  const cloudStatus = liveStatuses.cloudinary;
  const cloudMetrics = cloudStatus?.metrics || {};
  const cloudCreditsUsed = Number(cloudMetrics.credits_used ?? 0);
  const cloudCreditsLimit = Number(cloudMetrics.credits_limit ?? 0);
  const cloudCreditsPct = cloudCreditsLimit > 0 ? Math.min(100, (cloudCreditsUsed / cloudCreditsLimit) * 100) : 0;
  const cloudStorageBytes = cloudMetrics.storage_used_bytes;

  const dbStatus = liveStatuses.database;
  const dbMetrics = dbStatus?.metrics || {};
  const dbStorage = dbMetrics.storage || {};
  const dbUsedPct = Number(dbStorage.used_percent ?? 0);
  const dbTables: Array<{ schema: string; table: string; rows: number; total_bytes: number; total_human: string }> =
    dbMetrics.tables || [];
  const dbVec = dbMetrics.vectors || {};
  const dbVecCols: Array<{ table: string; column: string; type: string; populated_vectors: number; total_rows: number }> =
    dbVec.columns || [];
  const maxTableBytes = Math.max(1, ...dbTables.map((t) => t.total_bytes || 0));

  return (
    <div className="glass-panel p-5 space-y-5">
      {/* Header & Live Connectivity Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center">
            <BarChart3 size={17} />
          </div>
          <div>
            <h2 className="text-sm font-extrabold text-[var(--text-primary)]">
              API Connectivity &amp; Usage Telemetry
            </h2>
            <p className="text-[10px] text-[var(--text-secondary)]">
              Live online verification ({onlineCount}/{statusChips.length} connected) alongside AI token/call &amp; Redis/storage usage
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onRefreshLiveStatus}
          disabled={isCheckingStatus}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] hover:border-[var(--accent-primary)] text-[11px] font-bold cursor-pointer disabled:opacity-50"
        >
          <RefreshCw size={12} className={isCheckingStatus ? 'animate-spin' : ''} />
          <span>{isCheckingStatus ? 'Checking Online Status...' : 'Check Live Status'}</span>
        </button>
      </div>

      {/* Live Key Connectivity Matrix */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
        {statusChips.map((chip) => {
          const live = liveStatuses[chip.id];
          const isOnline = live?.status === 'ok';
          const isError = live?.status === 'error';
          return (
            <div
              key={chip.id}
              title={live?.detail || (chip.configured ? 'Configured' : 'Not configured')}
              className={`p-2.5 rounded-xl border text-left transition-all ${
                isOnline
                  ? 'bg-emerald-500/10 border-emerald-500/30'
                  : isError
                    ? 'bg-rose-500/10 border-rose-500/30'
                    : 'bg-[var(--card-bg)] border-[var(--border-subtle)]'
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-bold text-[var(--text-primary)] truncate">{chip.label}</span>
                {isOnline ? (
                  <Wifi size={12} className="text-emerald-400 shrink-0" />
                ) : isError ? (
                  <WifiOff size={12} className="text-rose-400 shrink-0" />
                ) : (
                  <Activity size={12} className="text-[var(--text-secondary)] shrink-0" />
                )}
              </div>
              <div className="mt-1 flex items-center justify-between text-[10px] font-mono">
                <span
                  className={
                    isOnline
                      ? 'text-emerald-400 font-bold'
                      : isError
                        ? 'text-rose-400 font-bold'
                        : 'text-[var(--text-secondary)]'
                  }
                >
                  {isOnline ? 'Online' : isError ? 'Offline' : isCheckingStatus ? 'Checking…' : chip.configured ? 'Pending' : 'No Key'}
                </span>
                {live?.latency_ms ? <span className="text-[var(--text-secondary)]">{live.latency_ms}ms</span> : null}
              </div>
            </div>
          );
        })}
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* Chart 1: AI Provider Usage Graph */}
        <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-extrabold text-[var(--text-primary)]">AI Provider Usage Distribution</h3>
              <p className="text-[10px] text-[var(--text-secondary)] font-mono">
                Total: {totalCalls.toLocaleString()} calls • {totalTokens.toLocaleString()} tokens
              </p>
            </div>
            <div className="flex items-center gap-1 bg-[var(--input-bg)] p-1 rounded-xl border border-[var(--border-subtle)]">
              {(
                [
                  { id: 'tokens', label: 'Tokens' },
                  { id: 'calls', label: 'Calls' },
                  { id: 'latency', label: 'Latency' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setChartMetric(tab.id)}
                  className={`px-2 py-0.5 rounded-lg text-[10px] font-bold cursor-pointer transition-all ${
                    chartMetric === tab.id
                      ? 'bg-[var(--accent-primary)] text-[var(--text-inverse)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2.5">
            {providerChartRows.length > 0 ? (
              providerChartRows.map((row) => {
                const displayVal =
                  chartMetric === 'calls'
                    ? `${row.calls.toLocaleString()} calls`
                    : chartMetric === 'latency'
                      ? `${row.latency} ms`
                      : `${row.tokens.toLocaleString()} tok`;
                const barGradient =
                  row.liveStatus === 'ok'
                    ? 'from-emerald-400 to-cyan-400'
                    : row.liveStatus === 'error'
                      ? 'from-rose-400 to-amber-400'
                      : 'from-[var(--accent-primary)] to-sky-400';

                return (
                  <div key={row.name} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            row.liveStatus === 'ok'
                              ? 'bg-emerald-400'
                              : row.liveStatus === 'error'
                                ? 'bg-rose-400'
                                : 'bg-slate-400'
                          }`}
                        />
                        <span className="font-bold text-[var(--text-primary)] truncate">
                          P{row.priority} {row.name}
                        </span>
                      </div>
                      <span className="font-mono text-[10px] text-[var(--text-secondary)] shrink-0">{displayVal}</span>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-[var(--input-bg)] border border-[var(--border-subtle)] overflow-hidden">
                      <div
                        className={`h-full rounded-full bg-gradient-to-r ${barGradient} transition-all duration-500`}
                        style={{ width: `${row.val > 0 ? Math.max(6, row.pct) : 0}%` }}
                      />
                    </div>
                  </div>
                );
              })
            ) : (
              <div className="text-[11px] text-[var(--text-secondary)] py-6 text-center">
                No AI provider usage recorded yet.
              </div>
            )}
          </div>
        </div>

        {/* Chart 2: Redis & Cloud Storage Usage */}
        <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-3.5">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-xs font-extrabold text-[var(--text-primary)]">Redis &amp; Storage Capacity Usage</h3>
              <p className="text-[10px] text-[var(--text-secondary)] font-mono">
                Rate ceiling: {apiConfig?.rate_limit_requests_per_minute ?? 100} req/min
              </p>
            </div>
            <Database size={15} className="text-[var(--accent-primary)]" />
          </div>

          {/* Redis Usage Meter */}
          <div className="p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] flex items-center gap-3">
            <RingGauge
              percent={redisPct}
              colorClass={redisStatus?.status === 'ok' ? 'text-emerald-400' : 'text-rose-400'}
              label={`${redisPct < 1 && redisUsedBytes > 0 ? '<1' : Math.round(redisPct)}%`}
            />
            <div className="flex-1 min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--text-primary)] truncate">
                  {redisMetrics.provider_type || 'Redis Cache'}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-mono font-bold ${
                    redisStatus?.status === 'ok'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-rose-500/15 text-rose-400'
                  }`}
                >
                  {redisStatus?.status === 'ok' ? (
                    <>
                      <CheckCircle2 size={10} /> Online ({redisStatus.latency_ms}ms)
                    </>
                  ) : (
                    'Offline / Unchecked'
                  )}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--card-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-all duration-500"
                  style={{ width: `${redisUsedBytes > 0 ? Math.max(4, redisPct) : 0}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between text-[10px] font-mono text-[var(--text-secondary)]">
                <span>
                  Used: {redisMetrics.used_memory_human || formatBytes(redisUsedBytes)} /{' '}
                  {redisMetrics.max_memory_human || (redisMaxBytes ? formatBytes(redisMaxBytes) : '—')}
                </span>
                <span>Keys: {redisMetrics.keys_count ?? 0}</span>
              </div>
            </div>
          </div>

          {/* Cloudinary Storage Meter */}
          <div className="p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] flex items-center gap-3">
            <RingGauge
              percent={cloudCreditsPct}
              colorClass={cloudStatus?.status === 'ok' ? 'text-sky-400' : 'text-rose-400'}
              label={`${Math.round(cloudCreditsPct)}%`}
            />
            <div className="flex-1 min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--text-primary)] truncate">
                  Cloudinary Storage ({apiConfig?.cloudinary.cloud_name || 'N/A'})
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-mono font-bold ${
                    cloudStatus?.status === 'ok'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-rose-500/15 text-rose-400'
                  }`}
                >
                  {cloudStatus?.status === 'ok' ? `Online (${cloudStatus.latency_ms}ms)` : 'Offline / Unchecked'}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--card-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-sky-400 transition-all duration-500"
                  style={{ width: `${cloudCreditsUsed > 0 ? Math.max(4, cloudCreditsPct) : 0}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between text-[10px] font-mono text-[var(--text-secondary)]">
                <span>
                  Storage: {cloudStorageBytes != null ? formatBytes(cloudStorageBytes) : '—'} • Objects:{' '}
                  {cloudMetrics.objects_count ?? '—'}
                </span>
                <span>
                  Credits: {cloudCreditsLimit > 0 ? `${cloudCreditsUsed}/${cloudCreditsLimit}` : '—'}
                </span>
              </div>
            </div>
          </div>

          {/* Supabase Cloud Database Storage Meter */}
          <div className="p-3 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] flex items-center gap-3">
            <RingGauge
              percent={dbUsedPct}
              colorClass={dbStatus?.status === 'ok' ? 'text-violet-400' : 'text-rose-400'}
              label={`${dbUsedPct < 1 && dbUsedPct > 0 ? '<1' : Math.round(dbUsedPct)}%`}
            />
            <div className="flex-1 min-w-0 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--text-primary)] truncate">
                  {dbMetrics.provider || 'Supabase Cloud PostgreSQL'}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-mono font-bold ${
                    dbStatus?.status === 'ok'
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-rose-500/15 text-rose-400'
                  }`}
                >
                  {dbStatus?.status === 'ok' ? `Online (${dbStatus.latency_ms}ms)` : 'Unchecked'}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--card-bg)] overflow-hidden">
                <div
                  className="h-full rounded-full bg-violet-400 transition-all duration-500"
                  style={{ width: `${dbUsedPct > 0 ? Math.max(4, dbUsedPct) : 0}%` }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between text-[10px] font-mono text-[var(--text-secondary)]">
                <span>
                  Used: {dbStorage.used_human || '—'} / {dbStorage.quota_mb ? `${dbStorage.quota_mb} MB` : '—'}
                </span>
                <span>
                  Left: {dbStorage.remaining_human || '—'} • Tables: {dbMetrics.tables_count ?? dbTables.length}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Supabase Database Storage, Tables & pgvector Explorer */}
      {dbStatus?.status === 'ok' && (
        <div className="p-4 rounded-2xl bg-[var(--card-bg)] border border-[var(--border-subtle)] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
            <div>
              <h3 className="text-xs font-extrabold text-[var(--text-primary)]">
                Supabase Database Storage, Tables &amp; Vector Telemetry
              </h3>
              <p className="text-[10px] text-[var(--text-secondary)] font-mono">
                {dbMetrics.version || 'PostgreSQL'} • Active Conns: {dbMetrics.active_connections ?? '—'} •{' '}
                {dbVec.extension_installed ? `pgvector v${dbVec.extension_version}` : 'pgvector inactive'}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
              <span className="px-2 py-0.5 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                Used: <strong>{dbStorage.used_human || '—'}</strong>
              </span>
              <span className="px-2 py-0.5 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                Left: <strong>{dbStorage.remaining_human || '—'}</strong>
              </span>
              {dbVecCols.map((vc) => (
                <span
                  key={`${vc.table}.${vc.column}`}
                  className="px-2 py-0.5 rounded-lg bg-violet-500/10 text-violet-300 border border-violet-500/30"
                >
                  {vc.table}.{vc.column} ({vc.type}): {vc.populated_vectors}/{vc.total_rows} vectors
                </span>
              ))}
            </div>
          </div>

          {dbTables.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-64 overflow-y-auto pr-1 scrollbar-thin">
              {dbTables.map((t) => {
                const barPct = t.total_bytes > 0 ? Math.max(6, Math.round((t.total_bytes / maxTableBytes) * 100)) : 4;
                return (
                  <div
                    key={`${t.schema}.${t.table}`}
                    className="p-2.5 rounded-xl bg-[var(--input-bg)] border border-[var(--border-subtle)] space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="font-bold text-[var(--text-primary)] truncate">{t.table}</span>
                      <span className="text-[var(--text-secondary)] shrink-0">{t.total_human}</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-[var(--card-bg)] overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-violet-400 to-cyan-400 transition-all duration-500"
                        style={{ width: `${barPct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] font-mono text-[var(--text-secondary)]">
                      <span>Rows: {t.rows.toLocaleString()}</span>
                      <span>{t.schema}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
