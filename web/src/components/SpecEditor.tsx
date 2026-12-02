import { useState } from 'react';
import type { AppSpec, EnvVar, Mount, Port } from '../api';

const ADVANCED_KEYS = [
  'build',
  'command',
  'entrypoint',
  'labels',
  'healthcheck',
  'hostname',
  'user',
  'workingDir',
  'privileged',
  'capAdd',
  'devices',
  'extraHosts',
  'memoryMb',
  'cpus',
] as const;

export const emptySpec = (): AppSpec => ({
  image: '',
  env: [],
  ports: [],
  mounts: [],
  networks: [],
  restartPolicy: 'unless-stopped',
  labels: {},
});

function advancedOf(spec: AppSpec): string {
  const adv: Record<string, unknown> = {};
  for (const k of ADVANCED_KEYS) if (spec[k] !== undefined) adv[k] = spec[k];
  return JSON.stringify(adv, null, 2);
}

/** Parses the advanced JSON and merges it into the spec; throws on invalid JSON or unknown keys. */
export function mergeAdvanced(spec: AppSpec, advancedJson: string): AppSpec {
  const parsed: unknown = JSON.parse(advancedJson.trim() || '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Advanced settings must be a JSON object');
  for (const k of Object.keys(parsed)) {
    if (!(ADVANCED_KEYS as readonly string[]).includes(k)) throw new Error(`Unknown advanced setting "${k}"`);
  }
  const base: AppSpec = { ...spec };
  for (const k of ADVANCED_KEYS) delete base[k];
  return { ...base, ...(parsed as Record<string, unknown>) } as AppSpec;
}

export function SpecEditor({
  spec,
  onChange,
  advanced,
  onAdvancedChange,
}: {
  spec: AppSpec;
  onChange: (s: AppSpec) => void;
  advanced: string;
  onAdvancedChange: (s: string) => void;
}) {
  const set = <K extends keyof AppSpec>(k: K, v: AppSpec[K]) => onChange({ ...spec, [k]: v });
  const setEnv = (i: number, e: Partial<EnvVar>) => set('env', spec.env.map((x, j) => (j === i ? { ...x, ...e } : x)));
  const setPort = (i: number, p: Partial<Port>) => set('ports', spec.ports.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const setMount = (i: number, m: Partial<Mount>) => set('mounts', spec.mounts.map((x, j) => (j === i ? { ...x, ...m } : x)));

  return (
    <div className="spec-editor">
      <div className="grid2">
        <label>
          Image
          <input value={spec.image} onChange={(e) => set('image', e.target.value)} placeholder="ghcr.io/me/app:latest" required />
        </label>
        <label>
          Restart policy
          <select value={spec.restartPolicy} onChange={(e) => set('restartPolicy', e.target.value as AppSpec['restartPolicy'])}>
            <option value="unless-stopped">unless-stopped</option>
            <option value="always">always</option>
            <option value="on-failure">on-failure</option>
            <option value="no">no</option>
          </select>
        </label>
        <label>
          Registry (optional)
          <input
            value={spec.registry ?? ''}
            onChange={(e) => {
              const { registry: _r, ...rest } = spec;
              onChange(e.target.value ? { ...rest, registry: e.target.value } : (rest as AppSpec));
            }}
            placeholder="matched by image host when empty"
          />
        </label>
        <label>
          Networks (comma separated)
          <input
            value={spec.networks.join(', ')}
            onChange={(e) =>
              set(
                'networks',
                e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter((s) => s.length > 0),
              )
            }
            placeholder="bridge"
          />
        </label>
      </div>

      <h3>Environment</h3>
      <table className="edit-table">
        <tbody>
          {spec.env.map((e, i) => (
            <tr key={i}>
              <td>
                <input className="mono" value={e.key} onChange={(ev) => setEnv(i, { key: ev.target.value })} placeholder="KEY" />
              </td>
              <td>
                <input
                  className="mono"
                  type={e.secret ? 'password' : 'text'}
                  value={e.value ?? ''}
                  placeholder={e.secret && e.value === null ? '•••••• (unchanged)' : 'value'}
                  onChange={(ev) => setEnv(i, { value: ev.target.value })}
                />
              </td>
              <td>
                <label className="inline">
                  <input type="checkbox" checked={e.secret} onChange={(ev) => setEnv(i, { secret: ev.target.checked })} /> secret
                </label>
              </td>
              <td>
                <button className="link" onClick={() => set('env', spec.env.filter((_, j) => j !== i))}>
                  remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => set('env', [...spec.env, { key: '', value: '', secret: false }])}>+ Variable</button>

      <h3>Ports</h3>
      <table className="edit-table">
        <tbody>
          {spec.ports.map((p, i) => (
            <tr key={i}>
              <td>
                <input value={p.hostIp ?? ''} placeholder="host IP (all)" onChange={(e) => setPort(i, { hostIp: e.target.value || undefined })} />
              </td>
              <td>
                <input type="number" value={p.host} onChange={(e) => setPort(i, { host: Number(e.target.value) })} placeholder="host" />
              </td>
              <td>→</td>
              <td>
                <input type="number" value={p.container} onChange={(e) => setPort(i, { container: Number(e.target.value) })} placeholder="container" />
              </td>
              <td>
                <select value={p.protocol} onChange={(e) => setPort(i, { protocol: e.target.value as Port['protocol'] })}>
                  <option>tcp</option>
                  <option>udp</option>
                </select>
              </td>
              <td>
                <button className="link" onClick={() => set('ports', spec.ports.filter((_, j) => j !== i))}>
                  remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => set('ports', [...spec.ports, { host: 8080, container: 80, protocol: 'tcp' }])}>+ Port</button>

      <h3>Mounts</h3>
      <table className="edit-table">
        <tbody>
          {spec.mounts.map((m, i) => (
            <tr key={i}>
              <td>
                <select value={m.type} onChange={(e) => setMount(i, { type: e.target.value as Mount['type'] })}>
                  <option value="volume">volume</option>
                  <option value="bind">bind</option>
                </select>
              </td>
              <td>
                <input value={m.source} placeholder={m.type === 'volume' ? 'volume name' : '/host/path'} onChange={(e) => setMount(i, { source: e.target.value })} />
              </td>
              <td>→</td>
              <td>
                <input value={m.target} placeholder="/container/path" onChange={(e) => setMount(i, { target: e.target.value })} />
              </td>
              <td>
                <label className="inline">
                  <input type="checkbox" checked={m.readOnly} onChange={(e) => setMount(i, { readOnly: e.target.checked })} /> read-only
                </label>
              </td>
              <td>
                <button className="link" onClick={() => set('mounts', spec.mounts.filter((_, j) => j !== i))}>
                  remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => set('mounts', [...spec.mounts, { type: 'volume', source: '', target: '', readOnly: false }])}>+ Mount</button>

      <h3>Advanced (JSON)</h3>
      <p className="muted small">
        Optional: {ADVANCED_KEYS.join(', ')}. Example build config:{' '}
        <code>{'{"build": {"context": "https://github.com/me/app.git#main"}}'}</code>
      </p>
      <textarea className="code" rows={8} value={advanced} onChange={(e) => onAdvancedChange(e.target.value)} />
    </div>
  );
}

export function useSpecState(initial: AppSpec) {
  const [spec, setSpec] = useState<AppSpec>(initial);
  const [advanced, setAdvanced] = useState<string>(advancedOf(initial));
  return {
    spec,
    setSpec,
    advanced,
    setAdvanced,
    reset: (s: AppSpec) => {
      setSpec(s);
      setAdvanced(advancedOf(s));
    },
    result: () => mergeAdvanced(spec, advanced),
  };
}
