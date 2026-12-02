import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { del, formatBytes, get, post, type App, type ContainerStats, type ContainerSummary } from '../api';
import { ContainerSettingsPanel } from '../components/ContainerSettings';
import { ActionButton, Badge, ErrorBox, Loading, LogStream, Page } from '../components/ui';

function ports(c: ContainerSummary) {
  return c.ports
    .filter((p) => p.publicPort)
    .map((p) => `${p.publicPort}→${p.privatePort}/${p.type}`)
    .filter((v, i, a) => a.indexOf(v) === i)
    .join(', ');
}

export function ContainersPage() {
  const [filter, setFilter] = useState('');
  const q = useQuery({
    queryKey: ['containers'],
    queryFn: () => get<{ containers: ContainerSummary[] }>('/api/containers'),
    refetchInterval: 5000,
  });
  const list = (q.data?.containers ?? []).filter((c) => !filter || c.name.includes(filter) || c.image.includes(filter));

  return (
    <Page title="Containers" actions={<input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />}>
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
              <th>Ports</th>
              <th>Managed by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <tr key={c.id}>
                <td>
                  <Link to={`/containers/${c.id}`}>{c.name}</Link>
                  {c.isSelf && <span className="muted small"> (DockFu)</span>}
                </td>
                <td>
                  <Badge value={c.state} /> {c.health && <Badge value={c.health} />}
                  <div className="small muted">{c.status}</div>
                </td>
                <td className="small">{c.image}</td>
                <td className="small">{ports(c)}</td>
                <td className="small">
                  {c.app ? <Link to={`/apps/${c.app}`}>app: {c.app}</Link> : c.stack ? <Link to={`/stacks/${c.stack}`}>stack: {c.stack}</Link> : '—'}
                </td>
                <td className="row-actions">
                  {c.state === 'running' ? (
                    <>
                      <ActionButton label="Restart" run={() => post(`/api/containers/${c.id}/restart`)} invalidate={[['containers']]} />
                      {!c.isSelf && <ActionButton label="Stop" run={() => post(`/api/containers/${c.id}/stop`)} invalidate={[['containers']]} />}
                    </>
                  ) : (
                    <ActionButton label="Start" run={() => post(`/api/containers/${c.id}/start`)} invalidate={[['containers']]} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

type Inspect = {
  Id: string;
  Name: string;
  Created: string;
  State: { Status: string; Running: boolean; StartedAt: string; Health?: { Status: string } };
  Config: { Image: string; Env: string[] | null; Labels: Record<string, string> | null; Cmd: string[] | null };
  HostConfig: { RestartPolicy?: { Name: string } };
  Mounts: { Type: string; Name?: string; Source: string; Destination: string; RW: boolean }[];
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
};

function StatsPanel({ id }: { id: string }) {
  const q = useQuery({ queryKey: ['stats', id], queryFn: () => get<ContainerStats>(`/api/containers/${id}/stats`), refetchInterval: 3000 });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const s = q.data;
  return (
    <div className="tiles">
      <div className="tile">
        <div className="tile-value">{s.cpuPercent.toFixed(1)}%</div>
        <div className="tile-label">CPU</div>
      </div>
      <div className="tile">
        <div className="tile-value">{formatBytes(s.memoryUsageBytes)}</div>
        <div className="tile-label">
          memory ({s.memoryPercent.toFixed(1)}% of {formatBytes(s.memoryLimitBytes)})
        </div>
      </div>
      <div className="tile">
        <div className="tile-value">
          {formatBytes(s.networkRxBytes)} / {formatBytes(s.networkTxBytes)}
        </div>
        <div className="tile-label">net rx / tx</div>
      </div>
      <div className="tile">
        <div className="tile-value">
          {formatBytes(s.blockReadBytes)} / {formatBytes(s.blockWriteBytes)}
        </div>
        <div className="tile-label">disk read / write</div>
      </div>
      <div className="tile">
        <div className="tile-value">{s.pids}</div>
        <div className="tile-label">processes</div>
      </div>
    </div>
  );
}

export function ContainerDetailPage() {
  const { id } = useParams() as { id: string };
  const navigate = useNavigate();
  const [tab, setTab] = useState<'logs' | 'stats' | 'env' | 'settings' | 'inspect'>('logs');
  const q = useQuery({ queryKey: ['container', id], queryFn: () => get<Inspect>(`/api/containers/${id}`), refetchInterval: 5000 });
  const apps = useQuery({ queryKey: ['apps'], queryFn: () => get<{ apps: App[] }>('/api/apps') });

  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const c = q.data;
  const name = c.Name.replace(/^\//, '');
  const appLabel = c.Config.Labels?.['dockfu.app'];
  const isApp = apps.data?.apps.some((a) => a.name === name) ?? false;
  const stack = c.Config.Labels?.['com.docker.compose.project'];

  return (
    <Page
      title={
        <>
          {name} <Badge value={c.State.Health?.Status ?? c.State.Status} />
        </>
      }
      actions={
        <>
          {c.State.Running ? (
            <>
              <ActionButton label="Restart" run={() => post(`/api/containers/${id}/restart`)} invalidate={[['container', id]]} />
              <ActionButton label="Stop" run={() => post(`/api/containers/${id}/stop`)} invalidate={[['container', id]]} />
            </>
          ) : (
            <ActionButton label="Start" run={() => post(`/api/containers/${id}/start`)} invalidate={[['container', id]]} />
          )}
          {!isApp && !stack && (
            <ActionButton
              label="Adopt as app"
              run={() => post(`/api/apps/adopt/${id}`)}
              invalidate={[['apps']]}
              onDone={() => navigate(`/apps/${name}`)}
            />
          )}
          <ActionButton
            label="Remove"
            variant="danger"
            confirm={`Remove container ${name}? This cannot be undone.`}
            run={() => del(`/api/containers/${id}?force=true`)}
            invalidate={[['containers']]}
            onDone={() => navigate('/containers')}
          />
        </>
      }
    >
      <p className="muted small">
        {c.Config.Image} · created {new Date(c.Created).toLocaleString()}
        {(appLabel ?? isApp) && (
          <>
            {' '}
            · app <Link to={`/apps/${name}`}>{name}</Link>
          </>
        )}
        {stack && (
          <>
            {' '}
            · stack <Link to={`/stacks/${stack}`}>{stack}</Link>
          </>
        )}
      </p>
      <div className="tabs">
        {(['logs', 'stats', 'env', 'settings', 'inspect'] as const).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === 'logs' && <LogStream url={`/api/containers/${id}/logs?follow=true&tail=500&timestamps=true`} format="container" />}
      {tab === 'stats' && (c.State.Running ? <StatsPanel id={id} /> : <div className="muted">Container is not running.</div>)}
      {tab === 'env' && (
        <table>
          <tbody>
            {(c.Config.Env ?? []).map((e) => {
              const i = e.indexOf('=');
              return (
                <tr key={e}>
                  <td className="mono">{e.slice(0, i)}</td>
                  <td className="mono small">{e.slice(i + 1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {tab === 'settings' && <ContainerSettingsPanel id={id} />}
      {tab === 'inspect' && <pre className="code">{JSON.stringify(c, null, 2)}</pre>}
    </Page>
  );
}
