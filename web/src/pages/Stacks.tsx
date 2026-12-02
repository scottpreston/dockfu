import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { del, get, post, put, type Deployment, type Stack } from '../api';
import { ActionButton, Badge, CopyBlock, DeploymentTable, ErrorBox, Loading, Page } from '../components/ui';

const SAMPLE = `services:
  web:
    image: nginx:alpine
    ports:
      - "8088:80"
    restart: unless-stopped
`;

function stackState(s: Stack) {
  if (!s.containers.length) return 'down';
  const running = s.containers.filter((c) => c.state === 'running').length;
  return running === s.containers.length ? 'running' : running === 0 ? 'exited' : 'partial';
}

export function StacksPage() {
  const q = useQuery({ queryKey: ['stacks'], queryFn: () => get<{ stacks: Stack[] }>('/api/stacks'), refetchInterval: 10000 });
  return (
    <Page
      title="Stacks"
      actions={
        <Link className="button primary" to="/stacks/new">
          New stack
        </Link>
      }
    >
      <p className="muted">
        Docker Compose projects. Use named volumes or absolute host paths for bind mounts: relative paths resolve inside the DockFu container.
      </p>
      <ErrorBox error={q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>State</th>
              <th>Containers</th>
              <th>Revision</th>
            </tr>
          </thead>
          <tbody>
            {q.data?.stacks.map((s) => (
              <tr key={s.name}>
                <td>
                  <Link to={`/stacks/${s.name}`}>{s.name}</Link>
                </td>
                <td>
                  <Badge value={stackState(s)} kind={stackState(s) === 'partial' ? 'warn' : undefined} />
                </td>
                <td>{s.containers.length}</td>
                <td>
                  {s.deployedRevision ?? '—'} / {s.currentRevision}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

export function NewStackPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [compose, setCompose] = useState(SAMPLE);
  const [env, setEnv] = useState('');
  const m = useMutation({
    mutationFn: async (up: boolean) => {
      await post('/api/stacks', { name, compose, env });
      if (up) await post(`/api/stacks/${name}/up`);
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['stacks'] });
      navigate(`/stacks/${name}`);
    },
  });
  return (
    <Page title="New stack">
      <label>
        Name (compose project name)
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="monitoring" />
      </label>
      <label>
        compose.yaml
        <textarea className="code" rows={18} value={compose} onChange={(e) => setCompose(e.target.value)} />
      </label>
      <label>
        .env (encrypted at rest)
        <textarea className="code" rows={5} value={env} onChange={(e) => setEnv(e.target.value)} placeholder="KEY=value" />
      </label>
      <div className="form-actions">
        <button disabled={m.isPending || !name} onClick={() => m.mutate(false)}>
          Create
        </button>
        <button className="primary" disabled={m.isPending || !name} onClick={() => m.mutate(true)}>
          Create &amp; deploy
        </button>
      </div>
      <ErrorBox error={m.error} />
    </Page>
  );
}

export function StackDetailPage() {
  const { name } = useParams() as { name: string };
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['stack', name], queryFn: () => get<{ stack: Stack }>(`/api/stacks/${name}`), refetchInterval: 5000 });
  const envQ = useQuery({ queryKey: ['stack-env', name], queryFn: () => get<{ env: string }>(`/api/stacks/${name}/env`) });
  const deployments = useQuery({
    queryKey: ['deployments', 'stack', name],
    queryFn: () => get<{ deployments: Deployment[] }>(`/api/deployments?targetType=stack&targetName=${encodeURIComponent(name)}`),
    refetchInterval: 3000,
  });
  const stack = q.data?.stack;
  if (q.error) return <ErrorBox error={q.error} />;
  if (!stack) return <Loading />;
  const inv = [['stack', name], ['deployments']];
  const go = (r: unknown) => navigate(`/deployments/${(r as { deployment: Deployment }).deployment.id}`);

  return (
    <Page
      title={name}
      actions={
        <>
          <ActionButton label="Deploy (pull + up)" variant="primary" run={() => post(`/api/stacks/${name}/up`)} invalidate={inv} onDone={go} />
          <ActionButton label="Restart" run={() => post(`/api/stacks/${name}/restart`)} invalidate={inv} onDone={go} />
          <ActionButton label="Down" confirm={`Stop and remove the containers of ${name}?`} run={() => post(`/api/stacks/${name}/down`)} invalidate={inv} onDone={go} />
          <ActionButton label="Rollback" confirm={`Roll ${name} back to the previous deployed revision?`} run={() => post(`/api/stacks/${name}/rollback`)} invalidate={inv} onDone={go} />
          <ActionButton
            label="Delete"
            variant="danger"
            confirm={`Bring ${name} down and delete it?`}
            run={() => del(`/api/stacks/${name}?down=true`)}
            invalidate={[['stacks']]}
            onDone={() => navigate('/stacks')}
          />
        </>
      }
    >
      <p className="muted small">
        revision {stack.currentRevision}
        {stack.deployedRevision !== null ? ` (deployed: ${stack.deployedRevision})` : ' (never deployed)'}
      </p>
      <h3>Containers</h3>
      {stack.containers.length === 0 ? (
        <div className="muted">No containers.</div>
      ) : (
        <ul>
          {stack.containers.map((c) => (
            <li key={c.id}>
              <Link to={`/containers/${c.id}`}>{c.name}</Link> <Badge value={c.health ?? c.state} /> <span className="small muted">{c.image}</span>
            </li>
          ))}
        </ul>
      )}
      <h3>Trigger from Jenkins / CI</h3>
      <CopyBlock text={`curl --fail -X POST -H "X-API-Key: $DOCKFU_API_KEY" "${window.location.origin}/api/stacks/${name}/up?wait=true"`} />
      {envQ.error ? <ErrorBox error={envQ.error} /> : envQ.data ? <StackEditor key={stack.currentRevision} name={name} compose={stack.compose} env={envQ.data.env} /> : <Loading />}
      <h3>Deployments</h3>
      {deployments.data && <DeploymentTable deployments={deployments.data.deployments} showTarget={false} />}
    </Page>
  );
}

function StackEditor({ name, compose: initialCompose, env: initialEnv }: { name: string; compose: string; env: string }) {
  const qc = useQueryClient();
  const [compose, setCompose] = useState(initialCompose);
  const [env, setEnv] = useState(initialEnv);
  const save = useMutation({
    mutationFn: async (up: boolean) => {
      await put(`/api/stacks/${name}`, { compose, env });
      if (up) await post(`/api/stacks/${name}/up`);
    },
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <>
      <h3>compose.yaml</h3>
      <textarea className="code" rows={18} value={compose} onChange={(e) => setCompose(e.target.value)} />
      <h3>.env</h3>
      <textarea className="code" rows={5} value={env} onChange={(e) => setEnv(e.target.value)} />
      <div className="form-actions">
        <button disabled={save.isPending} onClick={() => save.mutate(false)}>
          Save
        </button>
        <button className="primary" disabled={save.isPending} onClick={() => save.mutate(true)}>
          Save &amp; deploy
        </button>
      </div>
      <ErrorBox error={save.error} />
    </>
  );
}
