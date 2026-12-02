import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, formatBytes, get, post, type App, type Backup, type Stack, type VolumeSummary } from '../api';
import { ActionButton, Badge, ErrorBox, Loading, Modal, Page } from '../components/ui';

type Sel = 'all' | string[];

function SelectList({ label, options, value, onChange }: { label: string; options: string[]; value: Sel; onChange: (v: Sel) => void }) {
  return (
    <fieldset>
      <legend>{label}</legend>
      <label className="inline">
        <input type="checkbox" checked={value === 'all'} onChange={(e) => onChange(e.target.checked ? 'all' : [])} /> all
      </label>
      {value !== 'all' &&
        options.map((o) => (
          <label className="inline" key={o}>
            <input
              type="checkbox"
              checked={value.includes(o)}
              onChange={(e) => onChange(e.target.checked ? [...value, o] : value.filter((x) => x !== o))}
            />{' '}
            {o}
          </label>
        ))}
      {options.length === 0 && <span className="muted small">none</span>}
    </fieldset>
  );
}

function NewBackup({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const apps = useQuery({ queryKey: ['apps'], queryFn: () => get<{ apps: App[] }>('/api/apps') });
  const stacks = useQuery({ queryKey: ['stacks'], queryFn: () => get<{ stacks: Stack[] }>('/api/stacks') });
  const volumes = useQuery({ queryKey: ['volumes'], queryFn: () => get<{ volumes: VolumeSummary[] }>('/api/volumes') });
  const [sel, setSel] = useState<{ apps: Sel; stacks: Sel; volumes: Sel; db: boolean }>({ apps: 'all', stacks: 'all', volumes: [], db: true });
  const m = useMutation({
    mutationFn: () => post('/api/backups', sel),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['backups'] });
      onClose();
    },
  });
  return (
    <Modal title="New backup" onClose={onClose}>
      <SelectList label="App configs" options={apps.data?.apps.map((a) => a.name) ?? []} value={sel.apps} onChange={(apps) => setSel({ ...sel, apps })} />
      <SelectList label="Stack configs" options={stacks.data?.stacks.map((s) => s.name) ?? []} value={sel.stacks} onChange={(stacks) => setSel({ ...sel, stacks })} />
      <SelectList
        label="Volume data"
        options={volumes.data?.volumes.map((v) => v.name) ?? []}
        value={sel.volumes}
        onChange={(volumes) => setSel({ ...sel, volumes })}
      />
      <label className="inline">
        <input type="checkbox" checked={sel.db} onChange={(e) => setSel({ ...sel, db: e.target.checked })} /> DockFu database (settings, API keys, history)
      </label>
      <p className="muted small">Volume data is copied while containers keep running; stop an app first for a consistent copy of a database volume.</p>
      <ErrorBox error={m.error} />
      <div className="form-actions">
        <button className="primary" disabled={m.isPending} onClick={() => m.mutate()}>
          Start backup
        </button>
      </div>
    </Modal>
  );
}

function Restore({ backup, onClose }: { backup: Backup; onClose: () => void }) {
  const qc = useQueryClient();
  const [sel, setSel] = useState<{ apps: Sel; stacks: Sel; volumes: Sel; db: boolean }>({ apps: [], stacks: [], volumes: [], db: false });
  const m = useMutation({
    mutationFn: () => post<{ notes: string[] }>(`/api/backups/${backup.id}/restore`, sel),
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <Modal title={`Restore ${backup.id}`} onClose={onClose}>
      <SelectList label="Apps" options={backup.includes.apps} value={sel.apps} onChange={(apps) => setSel({ ...sel, apps })} />
      <SelectList label="Stacks" options={backup.includes.stacks} value={sel.stacks} onChange={(stacks) => setSel({ ...sel, stacks })} />
      <SelectList label="Volumes (overwrites current data)" options={backup.includes.volumes} value={sel.volumes} onChange={(volumes) => setSel({ ...sel, volumes })} />
      {backup.includes.db && (
        <label className="inline">
          <input type="checkbox" checked={sel.db} onChange={(e) => setSel({ ...sel, db: e.target.checked })} /> DockFu database (applied on next restart)
        </label>
      )}
      <ErrorBox error={m.error} />
      {m.data && (
        <div className="ok-box">
          Restored.
          <ul>
            {m.data.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      <div className="form-actions">
        <button
          className="danger"
          disabled={m.isPending}
          onClick={() => {
            if (window.confirm('Restore the selected items? Current data for them will be replaced.')) m.mutate();
          }}
        >
          Restore
        </button>
      </div>
    </Modal>
  );
}

export function BackupsPage() {
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const q = useQuery({
    queryKey: ['backups'],
    queryFn: () => get<{ backups: Backup[] }>('/api/backups'),
    refetchInterval: (query) => (query.state.data?.backups.some((b) => b.status === 'running') ? 2000 : false),
  });
  return (
    <Page
      title="Backups"
      actions={
        <button className="primary" onClick={() => setCreating(true)}>
          New backup
        </button>
      }
    >
      <p className="muted">
        Backups are stored in <code>/data/backups</code>. Secrets inside stay encrypted, so restoring needs the same <code>DOCKFU_SECRET_KEY</code>.
      </p>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Backup</th>
              <th>Status</th>
              <th>Contents</th>
              <th>Size</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.backups.map((b) => (
              <tr key={b.id}>
                <td>
                  <div className="mono small">{b.id}</div>
                  <div className="small muted">
                    {new Date(b.createdAt).toLocaleString()} · {b.createdBy}
                  </div>
                </td>
                <td>
                  <Badge value={b.status} kind={b.status === 'running' ? 'info' : undefined} />
                  {b.error && <div className="small bad-text">{b.error}</div>}
                </td>
                <td className="small">
                  {b.includes.apps.length} apps · {b.includes.stacks.length} stacks · {b.includes.volumes.length} volumes
                  {b.includes.db ? ' · db' : ''}
                </td>
                <td>{b.sizeBytes !== null ? formatBytes(b.sizeBytes) : '—'}</td>
                <td className="row-actions">
                  {b.status === 'succeeded' && (
                    <>
                      <a className="button" href={`/api/backups/${b.id}/download`}>
                        Download
                      </a>
                      <button onClick={() => setRestoring(b)}>Restore</button>
                    </>
                  )}
                  <ActionButton label="Delete" confirm={`Delete backup ${b.id}?`} run={() => del(`/api/backups/${b.id}`)} invalidate={[['backups']]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {creating && <NewBackup onClose={() => setCreating(false)} />}
      {restoring && <Restore backup={restoring} onClose={() => setRestoring(null)} />}
    </Page>
  );
}
