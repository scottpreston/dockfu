import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { formatBytes, get, type App, type ContainerSummary, type Deployment, type Stack } from '../api';
import { Badge, DeploymentTable, ErrorBox, Page } from '../components/ui';

type SystemInfo = {
  dockerVersion: string;
  os: string;
  cpus: number;
  memoryBytes: number;
  containers: { total: number; running: number; stopped: number };
  images: number;
};

export function DashboardPage() {
  const info = useQuery({ queryKey: ['system'], queryFn: () => get<SystemInfo>('/api/system/info') });
  const containers = useQuery({
    queryKey: ['containers'],
    queryFn: () => get<{ containers: ContainerSummary[] }>('/api/containers'),
    refetchInterval: 10000,
  });
  const apps = useQuery({ queryKey: ['apps'], queryFn: () => get<{ apps: App[] }>('/api/apps') });
  const stacks = useQuery({ queryKey: ['stacks'], queryFn: () => get<{ stacks: Stack[] }>('/api/stacks') });
  const deployments = useQuery({
    queryKey: ['deployments', 'recent'],
    queryFn: () => get<{ deployments: Deployment[] }>('/api/deployments?limit=10'),
    refetchInterval: 5000,
  });

  const list = containers.data?.containers ?? [];
  const unhealthy = list.filter((c) => c.health === 'unhealthy' || c.state === 'restarting' || c.state === 'dead');

  return (
    <Page title="Dashboard">
      <ErrorBox error={info.error ?? containers.error} />
      <div className="tiles">
        <div className="tile">
          <div className="tile-value">
            {info.data ? `${info.data.containers.running}/${info.data.containers.total}` : '—'}
          </div>
          <div className="tile-label">containers running</div>
        </div>
        <div className="tile">
          <div className="tile-value">{apps.data?.apps.length ?? '—'}</div>
          <div className="tile-label">apps</div>
        </div>
        <div className="tile">
          <div className="tile-value">{stacks.data?.stacks.length ?? '—'}</div>
          <div className="tile-label">stacks</div>
        </div>
        <div className="tile">
          <div className={`tile-value ${unhealthy.length ? 'bad-text' : ''}`}>{containers.data ? unhealthy.length : '—'}</div>
          <div className="tile-label">need attention</div>
        </div>
        <div className="tile">
          <div className="tile-value">{info.data?.images ?? '—'}</div>
          <div className="tile-label">images</div>
        </div>
      </div>
      {info.data && (
        <p className="muted small">
          Docker {info.data.dockerVersion} · {info.data.os} · {info.data.cpus} CPUs · {formatBytes(info.data.memoryBytes)} RAM
        </p>
      )}

      {unhealthy.length > 0 && (
        <section>
          <h2>Needs attention</h2>
          <ul>
            {unhealthy.map((c) => (
              <li key={c.id}>
                <Link to={`/containers/${c.id}`}>{c.name}</Link> <Badge value={c.health ?? c.state} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>Apps</h2>
        {apps.data && apps.data.apps.length === 0 && (
          <p className="muted">
            No apps yet. <Link to="/apps/new">Create one</Link> or adopt an existing container from the Containers page.
          </p>
        )}
        <div className="cards">
          {apps.data?.apps.map((a) => (
            <Link key={a.name} to={`/apps/${a.name}`} className="card app-card">
              <strong>{a.name}</strong>
              <Badge value={a.container ? (a.container.health ?? a.container.state) : 'not deployed'} />
              <div className="small muted">{a.spec.image}</div>
            </Link>
          ))}
        </div>
      </section>

      <section>
        <h2>Recent deployments</h2>
        {deployments.data && <DeploymentTable deployments={deployments.data.deployments} />}
      </section>
    </Page>
  );
}
