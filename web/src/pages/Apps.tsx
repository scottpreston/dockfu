import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { del, get, post, put, type App, type Deployment, type Revision } from '../api';
import { emptySpec, SpecEditor, useSpecState } from '../components/SpecEditor';
import { ActionButton, Badge, CopyBlock, DeploymentTable, ErrorBox, Loading, Page } from '../components/ui';

export function AppsPage() {
  const q = useQuery({ queryKey: ['apps'], queryFn: () => get<{ apps: App[] }>('/api/apps'), refetchInterval: 10000 });
  return (
    <Page
      title="Apps"
      actions={
        <Link className="button primary" to="/apps/new">
          New app
        </Link>
      }
    >
      <p className="muted">
        Apps are single containers DockFu owns: their config is versioned and they can be redeployed, rebuilt and rolled back. To manage an
        existing container, open it on the Containers page and choose “Adopt as app”.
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
              <th>Image</th>
              <th>Revision</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.apps.map((a) => (
              <tr key={a.name}>
                <td>
                  <Link to={`/apps/${a.name}`}>{a.name}</Link>
                </td>
                <td>
                  <Badge value={a.container ? (a.container.health ?? a.container.state) : 'not deployed'} />
                </td>
                <td className="small">{a.spec.image}</td>
                <td>
                  {a.deployedRevision ?? '—'} / {a.currentRevision}
                  {a.deployedRevision !== a.currentRevision && <span className="small warn-text"> (undeployed changes)</span>}
                </td>
                <td className="row-actions">
                  <ActionButton label="Redeploy" run={() => post(`/api/apps/${a.name}/redeploy`)} invalidate={[['apps'], ['deployments']]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

export function NewAppPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const s = useSpecState(emptySpec());
  const [deployNow, setDeployNow] = useState(true);
  const m = useMutation({
    mutationFn: async () => {
      await post('/api/apps', { name, spec: s.result() });
      if (deployNow) await post(`/api/apps/${name}/deploy`);
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['apps'] });
      navigate(`/apps/${name}`);
    },
  });
  return (
    <Page title="New app">
      <label>
        Name (also the container name)
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="whoami" />
      </label>
      <SpecEditor spec={s.spec} onChange={s.setSpec} advanced={s.advanced} onAdvancedChange={s.setAdvanced} />
      <div className="form-actions">
        <label className="inline">
          <input type="checkbox" checked={deployNow} onChange={(e) => setDeployNow(e.target.checked)} /> Deploy after creating
        </label>
        <button className="primary" disabled={m.isPending || !name} onClick={() => m.mutate()}>
          Create app
        </button>
      </div>
      <ErrorBox error={m.error} />
    </Page>
  );
}

function ConfigTab({ app }: { app: App }) {
  const qc = useQueryClient();
  const s = useSpecState(app.spec);
  const [saved, setSaved] = useState(false);
  const m = useMutation({
    mutationFn: (andDeploy: boolean) =>
      put(`/api/apps/${app.name}`, { spec: s.result() }).then(() => (andDeploy ? post(`/api/apps/${app.name}/redeploy`) : null)),
    onSuccess: async () => {
      setSaved(true);
      await qc.invalidateQueries({ queryKey: ['app', app.name] });
      await qc.invalidateQueries({ queryKey: ['deployments'] });
    },
  });
  return (
    <div>
      <SpecEditor spec={s.spec} onChange={(v) => (setSaved(false), s.setSpec(v))} advanced={s.advanced} onAdvancedChange={s.setAdvanced} />
      <div className="form-actions">
        <button disabled={m.isPending} onClick={() => m.mutate(false)}>
          Save
        </button>
        <button className="primary" disabled={m.isPending} onClick={() => m.mutate(true)}>
          Save &amp; redeploy
        </button>
        {saved && <span className="ok-text">Saved</span>}
      </div>
      <ErrorBox error={m.error} />
    </div>
  );
}

function HistoryTab({ app }: { app: App }) {
  const revisions = useQuery({ queryKey: ['revisions', app.name, app.currentRevision], queryFn: () => get<{ revisions: Revision[] }>(`/api/apps/${app.name}/revisions`) });
  const deployments = useQuery({
    queryKey: ['deployments', 'app', app.name],
    queryFn: () => get<{ deployments: Deployment[] }>(`/api/deployments?targetType=app&targetName=${encodeURIComponent(app.name)}`),
    refetchInterval: 3000,
  });
  const deployedRevs = new Set((deployments.data?.deployments ?? []).filter((d) => d.status === 'succeeded').map((d) => d.revision));
  return (
    <div>
      <h3>Deployments</h3>
      {deployments.data && <DeploymentTable deployments={deployments.data.deployments} showTarget={false} />}
      <h3>Revisions</h3>
      <table>
        <tbody>
          {revisions.data?.revisions.map((r) => (
            <tr key={r.revision}>
              <td>r{r.revision}</td>
              <td className="small">{new Date(r.createdAt).toLocaleString()}</td>
              <td className="small">{r.createdBy}</td>
              <td>
                {r.revision === app.deployedRevision && <Badge value="deployed" kind="ok" />}
                {r.revision !== app.deployedRevision && deployedRevs.has(r.revision) && (
                  <ActionButton
                    label={`Roll back to r${r.revision}`}
                    confirm={`Roll ${app.name} back to revision ${r.revision}?`}
                    run={() => post(`/api/apps/${app.name}/rollback`, { revision: r.revision })}
                    invalidate={[['app', app.name], ['deployments']]}
                  />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AppDetailPage() {
  const { name } = useParams() as { name: string };
  const navigate = useNavigate();
  const [tab, setTab] = useState<'overview' | 'config' | 'history'>('overview');
  const q = useQuery({ queryKey: ['app', name], queryFn: () => get<{ app: App }>(`/api/apps/${name}`), refetchInterval: 5000 });
  const latest = useQuery({
    queryKey: ['deployments', 'app', name, 'latest'],
    queryFn: () => get<{ deployments: Deployment[] }>(`/api/deployments?targetType=app&targetName=${encodeURIComponent(name)}&limit=1`),
    refetchInterval: 3000,
  });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const app = q.data.app;
  const inv = [['app', name], ['deployments']];
  const last = latest.data?.deployments[0];
  const go = (r: unknown) => navigate(`/deployments/${(r as { deployment: Deployment }).deployment.id}`);

  return (
    <Page
      title={
        <>
          {app.name} <Badge value={app.container ? (app.container.health ?? app.container.state) : 'not deployed'} />
        </>
      }
      actions={
        <>
          <ActionButton label="Redeploy" variant="primary" run={() => post(`/api/apps/${name}/redeploy`)} invalidate={inv} onDone={go} />
          {app.spec.build && <ActionButton label="Rebuild" run={() => post(`/api/apps/${name}/rebuild`)} invalidate={inv} onDone={go} />}
          <ActionButton
            label="Rollback"
            confirm={`Roll ${name} back to its previous successful deployment?`}
            run={() => post(`/api/apps/${name}/rollback`)}
            invalidate={inv}
            onDone={go}
          />
          {app.container && <ActionButton label="Restart" run={() => post(`/api/apps/${name}/restart`)} invalidate={inv} />}
          <ActionButton
            label="Delete"
            variant="danger"
            confirm={`Delete app ${name} and remove its container?`}
            run={() => del(`/api/apps/${name}?removeContainer=true`)}
            invalidate={[['apps']]}
            onDone={() => navigate('/apps')}
          />
        </>
      }
    >
      <p className="muted small">
        {app.spec.image} · revision {app.currentRevision}
        {app.deployedRevision !== null ? ` (deployed: ${app.deployedRevision})` : ' (never deployed)'}
        {app.container && (
          <>
            {' '}
            · <Link to={`/containers/${app.container.id}`}>container</Link>
          </>
        )}
        {last && (
          <>
            {' '}
            · last deploy <Link to={`/deployments/${last.id}`}>#{last.id}</Link> <Badge value={last.status} kind={last.status === 'running' ? 'info' : undefined} />
          </>
        )}
      </p>
      <div className="tabs">
        {(['overview', 'config', 'history'] as const).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === 'overview' && (
        <div>
          <h3>Trigger from Jenkins / CI</h3>
          <p className="muted small">
            Create a write-scoped key under API Keys. With <code>wait=true</code> the request blocks until the deployment finishes and returns
            HTTP 422 if it fails, so <code>curl --fail</code> fails the build.
          </p>
          <CopyBlock text={`curl --fail -X POST -H "X-API-Key: $DOCKFU_API_KEY" "${window.location.origin}/api/apps/${name}/redeploy?wait=true"`} />
          <h3>Environment</h3>
          <table>
            <tbody>
              {app.spec.env.map((e) => (
                <tr key={e.key}>
                  <td className="mono">{e.key}</td>
                  <td className="mono small">{e.secret ? '••••••' : e.value}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Ports &amp; mounts</h3>
          <ul className="small">
            {app.spec.ports.map((p, i) => (
              <li key={`p${i}`}>
                {p.hostIp ? `${p.hostIp}:` : ''}
                {p.host} → {p.container}/{p.protocol}
              </li>
            ))}
            {app.spec.mounts.map((m, i) => (
              <li key={`m${i}`}>
                {m.type} {m.source} → {m.target}
                {m.readOnly ? ' (ro)' : ''}
              </li>
            ))}
          </ul>
        </div>
      )}
      {tab === 'config' && <ConfigTab key={app.currentRevision} app={app} />}
      {tab === 'history' && <HistoryTab app={app} />}
    </Page>
  );
}
