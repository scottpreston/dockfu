import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { get, post } from '../api';
import { Badge, ErrorBox, Loading, Modal, Page } from '../components/ui';

type DiscoveredProject = {
  name: string;
  origin: 'portainer' | 'host';
  workingDir: string | null;
  configFiles: string[];
  services: { service: string; container: string; state: string }[];
  status: 'importable' | 'managed' | 'portainer' | 'dockfu' | 'invalid_name';
  reason: string | null;
};

type DiscoveredContainer = {
  id: string;
  name: string;
  image: string;
  state: string;
  status: 'adoptable' | 'portainer' | 'invalid_name';
  reason: string | null;
};

type Preview = { name: string; source: 'files' | 'generated'; compose: string; env: string; filesRead: string[]; warnings: string[] };

type ImportResult = { name: string; ok: true; warnings: string[]; source?: 'files' | 'generated' } | { name: string; ok: false; error: string };

function Warnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="warn-text small">
      {warnings.map((w) => (
        <li key={w}>{w}</li>
      ))}
    </ul>
  );
}

function PreviewModal({ name, onClose }: { name: string; onClose: () => void }) {
  const q = useQuery({ queryKey: ['discovery-preview', name], queryFn: () => get<{ preview: Preview }>(`/api/discovery/projects/${encodeURIComponent(name)}`) });
  return (
    <Modal title={`Preview: ${name}`} onClose={onClose}>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : q.data ? (
        <>
          <p className="muted small">
            {q.data.preview.source === 'files'
              ? `Read from ${q.data.preview.filesRead.join(', ')}`
              : 'Generated from the running containers (the compose files could not be read)'}
          </p>
          <Warnings warnings={q.data.preview.warnings} />
          <h3>compose.yaml</h3>
          <pre className="code">{q.data.preview.compose}</pre>
          <h3>.env</h3>
          <pre className="code">{q.data.preview.env || '(none)'}</pre>
        </>
      ) : null}
    </Modal>
  );
}

function Results({ result, onClose }: { result: { projects: ImportResult[]; containers: ImportResult[] }; onClose: () => void }) {
  const rows = [...result.projects.map((r) => ({ kind: 'stack' as const, r })), ...result.containers.map((r) => ({ kind: 'app' as const, r }))];
  return (
    <Modal title="Import results" onClose={onClose}>
      <p className="muted small">Nothing was started or recreated. Review each stack (fix any warnings), then click Up; for apps, Deploy when you want DockFu to replace the container.</p>
      {rows.map(({ kind, r }) => (
        <div key={`${kind}:${r.name}`} className="card">
          <strong>
            {r.ok ? <Link to={`/${kind === 'stack' ? 'stacks' : 'apps'}/${r.name}`}>{r.name}</Link> : r.name}
          </strong>{' '}
          <Badge value={kind} kind="off" /> {r.ok ? <Badge value={r.source === 'generated' ? 'imported (generated)' : 'imported'} kind="ok" /> : <Badge value="failed" kind="bad" />}
          {r.ok ? <Warnings warnings={r.warnings} /> : <div className="error-box">{r.error}</div>}
        </div>
      ))}
    </Modal>
  );
}

export function ImportPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['discovery'], queryFn: () => get<{ projects: DiscoveredProject[]; containers: DiscoveredContainer[] }>('/api/discovery') });
  const [projects, setProjects] = useState<string[]>([]);
  const [containers, setContainers] = useState<string[]>([]);
  const [preview, setPreview] = useState<string | null>(null);
  const m = useMutation({
    mutationFn: () => post<{ projects: ImportResult[]; containers: ImportResult[] }>('/api/discovery/import', { projects, containers }),
    onSuccess: async () => {
      setProjects([]);
      setContainers([]);
      await qc.invalidateQueries();
    },
  });
  const toggle = (list: string[], set: (v: string[]) => void, name: string, on: boolean) => set(on ? [...list, name] : list.filter((x) => x !== name));

  return (
    <Page
      title="Import"
      actions={
        <button className="primary" disabled={m.isPending || projects.length + containers.length === 0} onClick={() => m.mutate()}>
          {m.isPending ? 'Importing…' : `Import selected (${projects.length + containers.length})`}
        </button>
      }
    >
      <p className="muted">
        Compose projects (including Portainer stacks) and containers running on this host that DockFu doesn't manage yet. Importing saves them as stacks and apps
        without touching the running containers.
      </p>
      <ErrorBox error={q.error ?? m.error} />
      {q.isPending ? (
        <Loading />
      ) : q.data ? (
        <>
          <h2>Compose projects</h2>
          {q.data.projects.length === 0 ? (
            <div className="muted">No compose projects found.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th />
                  <th>Project</th>
                  <th>From</th>
                  <th>Services</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.projects.map((p) => (
                  <tr key={p.name}>
                    <td>
                      <input
                        type="checkbox"
                        disabled={p.status !== 'importable'}
                        checked={projects.includes(p.name)}
                        onChange={(e) => toggle(projects, setProjects, p.name, e.target.checked)}
                      />
                    </td>
                    <td>
                      {p.name}
                      <div className="muted small mono">{p.configFiles.join(', ')}</div>
                    </td>
                    <td>{p.origin === 'portainer' ? 'Portainer' : 'host folder'}</td>
                    <td className="small">{p.services.map((s) => `${s.service} (${s.state})`).join(', ')}</td>
                    <td>
                      <Badge value={p.status === 'importable' ? 'importable' : p.status.replace('_', ' ')} kind={p.status === 'importable' ? 'ok' : 'off'} />
                      {p.reason && <div className="muted small">{p.reason}</div>}
                    </td>
                    <td>{p.status === 'importable' && <button onClick={() => setPreview(p.name)}>Preview</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2>Standalone containers</h2>
          {q.data.containers.length === 0 ? (
            <div className="muted">No unmanaged containers found.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th />
                  <th>Container</th>
                  <th>Image</th>
                  <th>State</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {q.data.containers.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <input
                        type="checkbox"
                        disabled={c.status !== 'adoptable'}
                        checked={containers.includes(c.name)}
                        onChange={(e) => toggle(containers, setContainers, c.name, e.target.checked)}
                      />
                    </td>
                    <td>{c.name}</td>
                    <td className="mono small">{c.image}</td>
                    <td>
                      <Badge value={c.state} />
                    </td>
                    <td>
                      <Badge value={c.status === 'adoptable' ? 'adoptable' : c.status.replace('_', ' ')} kind={c.status === 'adoptable' ? 'ok' : 'off'} />
                      {c.reason && <div className="muted small">{c.reason}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : null}
      {preview && <PreviewModal name={preview} onClose={() => setPreview(null)} />}
      {m.data && <Results result={m.data} onClose={() => m.reset()} />}
    </Page>
  );
}
