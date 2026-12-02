import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { get, put } from '../api';
import { ErrorBox, Loading } from './ui';

type Settings = {
  restartPolicy: 'no' | 'always' | 'unless-stopped' | 'on-failure';
  maxRetries: number;
  memoryMb: number;
  memorySwapMb: number;
  cpus: number;
  cpuShares: number;
};
type Owner = { kind: 'app' | 'stack'; name: string } | null;
type UpdateResult = { settings: Settings; owner: Owner; appRevision: number | null; warnings: string[] };

const num = (v: string) => (v.trim() === '' ? 0 : Number(v));

function Form({ id, initial, owner }: { id: string; initial: Settings; owner: Owner }) {
  const qc = useQueryClient();
  const [s, setS] = useState(initial);
  const m = useMutation({
    mutationFn: () => put<UpdateResult>(`/api/containers/${id}/settings`, s),
    onSuccess: async (r) => {
      setS(r.settings);
      await qc.invalidateQueries({ queryKey: ['container', id] });
      await qc.invalidateQueries({ queryKey: ['container-settings', id] });
      await qc.invalidateQueries({ queryKey: ['apps'] });
    },
  });
  const field = (key: keyof Settings, label: string, hint: string, step = '1') => (
    <label>
      {label}
      <input type="number" step={step} min={key === 'memorySwapMb' ? -1 : 0} value={s[key] as number} onChange={(e) => setS({ ...s, [key]: num(e.target.value) })} />
      <span className="muted small">{hint}</span>
    </label>
  );

  return (
    <form
      className="card narrow"
      onSubmit={(e) => {
        e.preventDefault();
        m.mutate();
      }}
    >
      {owner?.kind === 'app' && (
        <p className="muted small">
          Part of app <Link to={`/apps/${owner.name}`}>{owner.name}</Link>: changes are also saved to the app, so the next deploy keeps them.
        </p>
      )}
      {owner?.kind === 'stack' && (
        <p className="warn-text small">
          Part of stack <Link to={`/stacks/${owner.name}`}>{owner.name}</Link>: changes apply to this container now, but the stack's compose.yaml decides on the next Up.
          Change it there too to make them stick.
        </p>
      )}
      <label>
        Restart policy
        <select value={s.restartPolicy} onChange={(e) => setS({ ...s, restartPolicy: e.target.value as Settings['restartPolicy'], maxRetries: 0 })}>
          <option value="no">no: never restart</option>
          <option value="always">always</option>
          <option value="unless-stopped">unless-stopped: always, except after you stop it</option>
          <option value="on-failure">on-failure: only when it exits with an error</option>
        </select>
      </label>
      {s.restartPolicy === 'on-failure' && field('maxRetries', 'Max retries', '0 = keep retrying')}
      <div className="grid2">
        {field('memoryMb', 'Memory limit (MB)', '0 = no limit')}
        {field('memorySwapMb', 'Memory + swap (MB)', '0 = Docker default (2× memory), -1 = unlimited')}
        {field('cpus', 'CPU limit (CPUs)', '0 = no limit, e.g. 1.5', '0.1')}
        {field('cpuShares', 'CPU shares', '0 = default (1024); higher wins when busy')}
      </div>
      <p className="muted small">Applied to the running container without a restart. Removing an existing limit isn't possible live; Docker needs the container recreated for that.</p>
      <ErrorBox error={m.error} />
      {m.data && (
        <ul className="small">
          <li className="ok-text">Saved.</li>
          {m.data.warnings.map((w) => (
            <li key={w} className="warn-text">
              {w}
            </li>
          ))}
        </ul>
      )}
      <div className="form-actions">
        <button className="primary" disabled={m.isPending}>
          {m.isPending ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}

export function ContainerSettingsPanel({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['container-settings', id], queryFn: () => get<{ settings: Settings; owner: Owner }>(`/api/containers/${id}/settings`) });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  return <Form id={id} initial={q.data.settings} owner={q.data.owner} />;
}
