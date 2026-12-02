import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router';
import { get, type Deployment } from '../api';
import { DeploymentBadge, DeploymentTable, ErrorBox, Loading, LogStream, Page } from '../components/ui';

export function DeploymentsPage() {
  const q = useQuery({
    queryKey: ['deployments', 'all'],
    queryFn: () => get<{ deployments: Deployment[] }>('/api/deployments?limit=200'),
    refetchInterval: 5000,
  });
  return (
    <Page title="Deployments">
      <ErrorBox error={q.error} />
      {q.isPending ? <Loading /> : <DeploymentTable deployments={q.data?.deployments ?? []} />}
    </Page>
  );
}

export function DeploymentDetailPage() {
  const { id } = useParams() as { id: string };
  const q = useQuery({
    queryKey: ['deployment', id],
    queryFn: () => get<{ deployment: Deployment }>(`/api/deployments/${id}`),
    refetchInterval: (query) => {
      const s = query.state.data?.deployment.status;
      return s === 'queued' || s === 'running' ? 2000 : false;
    },
  });
  if (q.error) return <ErrorBox error={q.error} />;
  if (!q.data) return <Loading />;
  const d = q.data.deployment;
  return (
    <Page
      title={
        <>
          Deployment #{d.id} <DeploymentBadge d={d} />
        </>
      }
    >
      <p className="small">
        {d.action} {d.targetType} <Link to={`/${d.targetType}s/${d.targetName}`}>{d.targetName}</Link>
        {d.revision !== null && <> · revision {d.revision}</>} · by {d.triggeredBy} · {new Date(d.createdAt).toLocaleString()}
        {d.imageRef && (
          <>
            {' '}
            · image <code>{d.imageRef.slice(0, 19)}</code>
          </>
        )}
      </p>
      {d.error && <div className="error-box">{d.error}</div>}
      <LogStream url={`/api/deployments/${id}/logs?follow=true`} format="deployment" />
    </Page>
  );
}
