import { useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Route, Routes } from 'react-router';
import { get, post, type AuthStatus } from './api';
import { ErrorBox, Loading } from './components/ui';
import { ApiKeysPage } from './pages/ApiKeys';
import { AppDetailPage, AppsPage, NewAppPage } from './pages/Apps';
import { BackupsPage } from './pages/Backups';
import { ContainerDetailPage, ContainersPage } from './pages/Containers';
import { DashboardPage } from './pages/Dashboard';
import { DeploymentDetailPage, DeploymentsPage } from './pages/Deployments';
import { ImportPage } from './pages/Import';
import { ImagesPage, NetworksPage, VolumesPage } from './pages/Resources';
import { LoginPage } from './pages/Login';
import { RegistriesPage } from './pages/Registries';
import { SettingsPage } from './pages/Settings';
import { NewStackPage, StackDetailPage, StacksPage } from './pages/Stacks';

const NAV: [string, string][] = [
  ['/', 'Dashboard'],
  ['/containers', 'Containers'],
  ['/apps', 'Apps'],
  ['/stacks', 'Stacks'],
  ['/import', 'Import'],
  ['/deployments', 'Deployments'],
  ['/images', 'Images'],
  ['/volumes', 'Volumes'],
  ['/networks', 'Networks'],
  ['/backups', 'Backups'],
  ['/apikeys', 'API Keys'],
  ['/registries', 'Registries'],
  ['/settings', 'Settings'],
];

export function App() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['auth'], queryFn: () => get<AuthStatus>('/api/auth/status') });

  if (status.isPending) return <Loading />;
  if (status.error) return <ErrorBox error={status.error} />;
  if (!status.data.loggedIn) return <LoginPage setup={!status.data.setup} />;

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">
          <img src="/favicon.svg" alt="" /> DockFu
        </div>
        <nav>
          {NAV.map(([to, label]) => (
            <NavLink key={to} to={to} end={to === '/'}>
              {label}
            </NavLink>
          ))}
        </nav>
        <footer>
          <div className="small muted">
            {status.data.username} · v{status.data.version}
          </div>
          <button
            className="link small"
            onClick={() => {
              void post('/api/auth/logout').then(() => qc.invalidateQueries());
            }}
          >
            Log out
          </button>
        </footer>
      </aside>
      <main>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/containers" element={<ContainersPage />} />
          <Route path="/containers/:id" element={<ContainerDetailPage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/apps/new" element={<NewAppPage />} />
          <Route path="/apps/:name" element={<AppDetailPage />} />
          <Route path="/stacks" element={<StacksPage />} />
          <Route path="/stacks/new" element={<NewStackPage />} />
          <Route path="/stacks/:name" element={<StackDetailPage />} />
          <Route path="/import" element={<ImportPage />} />
          <Route path="/deployments" element={<DeploymentsPage />} />
          <Route path="/deployments/:id" element={<DeploymentDetailPage />} />
          <Route path="/images" element={<ImagesPage />} />
          <Route path="/volumes" element={<VolumesPage />} />
          <Route path="/networks" element={<NetworksPage />} />
          <Route path="/backups" element={<BackupsPage />} />
          <Route path="/apikeys" element={<ApiKeysPage />} />
          <Route path="/registries" element={<RegistriesPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="*" element={<div className="page">Not found</div>} />
        </Routes>
      </main>
    </div>
  );
}
