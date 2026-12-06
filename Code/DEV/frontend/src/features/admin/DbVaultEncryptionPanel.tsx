import React, { useEffect, useState } from 'react';
import { Copy, Check, Eye, EyeOff, KeyRound, Lock, RefreshCw, RotateCw, Shield } from 'lucide-react';
import type { ApiEncryptionPolicy, VaultKeyRecord } from '../../lib/api';

interface DbVaultEncryptionPanelProps {
  policy?: ApiEncryptionPolicy;
  vaultKeys: VaultKeyRecord[];
  canRevealSecrets: boolean;
  revealedValues: Record<string, string>;
  revealingKey: string | null;
  onRevealToggle: (keyName: string) => void;
  onApplyPolicy: (payload: {
    algorithm: string;
    kdf_iterations: number;
    auto_rotate_interval_hours: number;
    custom_seed?: string;
    reencrypt_now: boolean;
  }) => Promise<void>;
  onRotateNow: (customSeed?: string) => Promise<void>;
  isUpdatingPolicy: boolean;
  isRotating: boolean;
}

export const DbVaultEncryptionPanel: React.FC<DbVaultEncryptionPanelProps> = ({
  policy,
  vaultKeys,
  canRevealSecrets,
  revealedValues,
  revealingKey,
  onRevealToggle,
  onApplyPolicy,
  onRotateNow,
  isUpdatingPolicy,
  isRotating,
}) => {
  const [algorithm, setAlgorithm] = useState(policy?.algorithm || 'AES-256-GCM');
  const [kdfIterations, setKdfIterations] = useState<number>(policy?.kdf_iterations || 310000);
  const [rotateHours, setRotateHours] = useState<number>(policy?.auto_rotate_interval_hours ?? 0);
  const [customSeed, setCustomSeed] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (policy) {
      setAlgorithm(policy.algorithm);
      setKdfIterations(policy.kdf_iterations);
      setRotateHours(policy.auto_rotate_interval_hours ?? 0);
    }
  }, [policy?.algorithm, policy?.kdf_iterations, policy?.auto_rotate_interval_hours]);

  const handleAlgorithmChange = (nextAlgo: string) => {
    setAlgorithm(nextAlgo);
    const match = policy?.available_algorithms?.find((a) => a.algorithm === nextAlgo);
    if (match) {
      setKdfIterations(match.default_iterations);
    }
  };

  const handleCopyPlaintext = (keyName: string, val: string) => {
    navigator.clipboard.writeText(val);
    setCopiedKey(keyName);
    setTimeout(() => setCopiedKey((prev) => (prev === keyName ? null : prev)), 2000);
  };

  const algos = policy?.available_algorithms || [
    { algorithm: 'AES-128-GCM', strength: 'standard', key_bits: 128, default_iterations: 100000, description: 'AES-128-GCM AEAD (Fast, 128-bit)' },
    { algorithm: 'AES-256-GCM', strength: 'high', key_bits: 256, default_iterations: 310000, description: 'AES-256-GCM AEAD (Recommended, 256-bit)' },
    { algorithm: 'ChaCha20-Poly1305', strength: 'ultra', key_bits: 256, default_iterations: 600000, description: 'ChaCha20-Poly1305 AEAD (Maximum, 256-bit)' },
    { algorithm: 'Fernet-AES128', strength: 'fernet', key_bits: 128, default_iterations: 150000, description: 'Fernet AES-128-CBC + HMAC-SHA256' },
  ];

  return (
    <div className="glass-panel p-5 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] flex items-center justify-center">
            <Shield size={17} />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold text-[var(--text-primary)]">
                Database Key Vault (`api-env`) &amp; Encryption Policy
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                DB-Backed • v{policy?.current_key_version ?? 1}
              </span>
              <span className="px-2 py-0.5 rounded-full text-[9px] font-mono font-bold bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)]">
                {policy?.algorithm || 'AES-256-GCM'} ({policy?.strength || 'high'})
              </span>
            </div>
            <p className="text-[10px] text-[var(--text-secondary)]">
              All APIs, Cloudinary, Redis, JWT Security &amp; App Settings load directly from Supabase `"api-env"` (never `.env`).{' '}
              {canRevealSecrets
                ? 'Super Admin permission active: you can decrypt & view stored keys.'
                : 'Admin mode: masked previews only (Super Admin required to reveal plaintext).'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => onRotateNow(customSeed.trim() || undefined)}
          disabled={isRotating || isUpdatingPolicy}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 text-amber-300 border border-amber-500/30 hover:bg-amber-500/25 text-[11px] font-bold cursor-pointer disabled:opacity-50"
        >
          <RotateCw size={12} className={isRotating ? 'animate-spin' : ''} />
          <span>{isRotating ? 'Rotating Vault...' : 'Rotate Key Encryption Now'}</span>
        </button>
      </div>

      {/* Encryption Policy Controls */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
            Encryption Algorithm &amp; Strength
          </label>
          <select
            value={algorithm}
            onChange={(e) => handleAlgorithmChange(e.target.value)}
            className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
          >
            {algos.map((opt) => (
              <option key={opt.algorithm} value={opt.algorithm}>
                {opt.algorithm} ({opt.strength.toUpperCase()} • {opt.key_bits}-bit)
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
            PBKDF2 Key Strength (Iterations)
          </label>
          <select
            value={kdfIterations}
            onChange={(e) => setKdfIterations(Number(e.target.value))}
            className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
          >
            <option value={100000}>100,000 rounds (Standard / Fast)</option>
            <option value={150000}>150,000 rounds (Balanced)</option>
            <option value={310000}>310,000 rounds (OWASP High)</option>
            <option value={600000}>600,000 rounds (OWASP Ultra)</option>
            <option value={1000000}>1,000,000 rounds (Maximum)</option>
          </select>
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
            Auto-Rotation Time Frame
          </label>
          <select
            value={[0, 1, 24, 168, 720, 2160].includes(rotateHours) ? rotateHours : -1}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (v >= 0) setRotateHours(v);
            }}
            className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
          >
            <option value={0}>Manual Rotation Only</option>
            <option value={1}>Every 1 Hour</option>
            <option value={24}>Every 24 Hours (Daily)</option>
            <option value={168}>Every 7 Days (Weekly)</option>
            <option value={720}>Every 30 Days (Monthly)</option>
            <option value={2160}>Every 90 Days (Quarterly)</option>
          </select>
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold uppercase text-[var(--text-secondary)]">
            Custom Entropy Seed (Optional)
          </label>
          <input
            type="password"
            value={customSeed}
            onChange={(e) => setCustomSeed(e.target.value)}
            placeholder="Optional rotation passphrase"
            className="w-full px-3 py-2 bg-[var(--input-bg)] border border-[var(--border-subtle)] rounded-xl text-xs font-mono focus:outline-none focus:border-[var(--accent-primary)]"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] bg-[var(--card-bg)] border border-[var(--border-subtle)] rounded-xl px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-4 font-mono text-[var(--text-secondary)]">
          <span>
            Last Rotated:{' '}
            <strong className="text-[var(--text-primary)]">
              {policy?.last_rotated_at ? new Date(policy.last_rotated_at).toLocaleString() : 'Initial'}
            </strong>
          </span>
          <span>
            Next Rotation:{' '}
            <strong className="text-[var(--text-primary)]">
              {policy?.next_rotation_at ? new Date(policy.next_rotation_at).toLocaleString() : 'Manual'}
            </strong>
          </span>
          <span>
            Stored Rows: <strong className="text-[var(--text-primary)]">{vaultKeys.length}</strong>
          </span>
        </div>

        <button
          type="button"
          onClick={async () => {
            await onApplyPolicy({
              algorithm,
              kdf_iterations: kdfIterations,
              auto_rotate_interval_hours: rotateHours,
              custom_seed: customSeed.trim() || undefined,
              reencrypt_now: true,
            });
            setCustomSeed('');
          }}
          disabled={isUpdatingPolicy || isRotating}
          className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[var(--accent-primary)] text-[var(--text-inverse)] font-bold text-xs cursor-pointer disabled:opacity-50"
        >
          <RefreshCw size={12} className={isUpdatingPolicy ? 'animate-spin' : ''} />
          <span>{isUpdatingPolicy ? 'Re-Encrypting Vault...' : 'Apply Encryption & Re-Encrypt Keys'}</span>
        </button>
      </div>

      {/* Stored Keys Table in api-env */}
      {vaultKeys.length > 0 && (
        <div className="overflow-x-auto overflow-y-hidden scrollbar-thin rounded-xl border border-[var(--border-subtle)]">
          <table className="w-full text-left text-xs">
            <thead className="bg-[var(--card-bg)] text-[10px] uppercase text-[var(--text-secondary)] font-mono">
              <tr>
                <th className="py-2 px-3">Key Name</th>
                <th className="py-2 px-3">Value (DB Encrypted)</th>
                <th className="py-2 px-3">Cipher / Strength</th>
                <th className="py-2 px-3">Version</th>
                <th className="py-2 px-3 text-right">Super Admin View</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {vaultKeys.map((vk) => {
                const plaintext = revealedValues[vk.key_name];
                const isRevealed = plaintext !== undefined;
                return (
                  <tr key={vk.id} className="hover:bg-[var(--card-bg)]/50">
                    <td className="py-2 px-3 font-mono font-bold text-[var(--text-primary)] whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <KeyRound size={12} className="text-[var(--accent-primary)] shrink-0" />
                        <span>{vk.key_name}</span>
                      </div>
                    </td>
                    <td className="py-2 px-3 font-mono text-[11px] max-w-[260px] truncate">
                      {isRevealed ? (
                        <span className="text-emerald-300 select-all">{plaintext}</span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">{vk.masked_preview || '••••'}</span>
                      )}
                    </td>
                    <td className="py-2 px-3 font-mono text-[10px] text-[var(--text-secondary)] whitespace-nowrap">
                      {vk.encryption_algorithm} ({vk.kdf_iterations.toLocaleString()} KDF)
                    </td>
                    <td className="py-2 px-3 font-mono text-[10px]">
                      <span className="px-1.5 py-0.5 rounded bg-[var(--input-bg)] border border-[var(--border-subtle)]">
                        v{vk.key_version}
                      </span>
                    </td>
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      {canRevealSecrets ? (
                        <div className="inline-flex items-center gap-1">
                          {isRevealed && (
                            <button
                              type="button"
                              onClick={() => handleCopyPlaintext(vk.key_name, plaintext)}
                              className="p-1 rounded-lg bg-[var(--input-bg)] border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                              title="Copy decrypted key"
                            >
                              {copiedKey === vk.key_name ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onRevealToggle(vk.key_name)}
                            disabled={revealingKey === vk.key_name}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] border border-[var(--border-subtle)] text-[10px] font-bold cursor-pointer disabled:opacity-50"
                          >
                            {isRevealed ? <EyeOff size={11} /> : <Eye size={11} />}
                            <span>{revealingKey === vk.key_name ? '...' : isRevealed ? 'Hide' : 'View Key'}</span>
                          </button>
                        </div>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 text-[10px] font-mono text-[var(--text-secondary)]"
                          title="Only Super Admin can decrypt saved API keys"
                        >
                          <Lock size={11} /> Super Admin
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
