import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, formatBytes, get, post, type ImageSummary, type NetworkSummary, type VolumeSummary } from '../api';
import { ActionButton, ErrorBox, Loading, Page } from '../components/ui';

export function ImagesPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['images'], queryFn: () => get<{ images: ImageSummary[] }>('/api/images') });
  const [ref, setRef] = useState('');
  const pull = useMutation({
    mutationFn: () => post('/api/images/pull', { image: ref }),
    onSuccess: () => {
      setRef('');
      return qc.invalidateQueries({ queryKey: ['images'] });
    },
  });
  return (
    <Page
      title="Images"
      actions={
        <>
          <ActionButton
            label="Prune dangling"
            confirm="Remove all dangling images?"
            run={() => post('/api/images/prune', { all: false })}
            invalidate={[['images']]}
          />
          <ActionButton
            label="Prune unused"
            variant="danger"
            confirm="Remove ALL images not used by a container?"
            run={() => post('/api/images/prune', { all: true })}
            invalidate={[['images']]}
          />
        </>
      }
    >
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          pull.mutate();
        }}
      >
        <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder="image to pull, e.g. nginx:alpine" />
        <button disabled={!ref || pull.isPending}>{pull.isPending ? 'Pulling…' : 'Pull'}</button>
      </form>
      <ErrorBox error={pull.error ?? q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Tags</th>
              <th>ID</th>
              <th>Size</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.images.map((i) => (
              <tr key={i.id}>
                <td className="small">{i.tags.length ? i.tags.join(', ') : <span className="muted">&lt;none&gt;</span>}</td>
                <td className="mono small">{i.id.slice(7, 19)}</td>
                <td>{formatBytes(i.sizeBytes)}</td>
                <td className="small">{new Date(i.createdAt).toLocaleDateString()}</td>
                <td className="row-actions">
                  <ActionButton label="Remove" confirm="Remove this image?" run={() => del(`/api/images/${i.id}`)} invalidate={[['images']]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

export function VolumesPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['volumes'], queryFn: () => get<{ volumes: VolumeSummary[] }>('/api/volumes') });
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => post('/api/volumes', { name }),
    onSuccess: () => {
      setName('');
      return qc.invalidateQueries({ queryKey: ['volumes'] });
    },
  });
  return (
    <Page title="Volumes">
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="new volume name" />
        <button disabled={!name || create.isPending}>Create</button>
      </form>
      <ErrorBox error={create.error ?? q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Driver</th>
              <th>Used by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.volumes.map((v) => (
              <tr key={v.name}>
                <td className="mono small">{v.name}</td>
                <td>{v.driver}</td>
                <td className="small">{v.usedBy.join(', ') || <span className="muted">unused</span>}</td>
                <td className="row-actions">
                  <ActionButton
                    label="Remove"
                    variant="danger"
                    confirm={`Delete volume ${v.name} and ALL its data?`}
                    run={() => del(`/api/volumes/${encodeURIComponent(v.name)}`)}
                    invalidate={[['volumes']]}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}

export function NetworksPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['networks'], queryFn: () => get<{ networks: NetworkSummary[] }>('/api/networks') });
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => post('/api/networks', { name }),
    onSuccess: () => {
      setName('');
      return qc.invalidateQueries({ queryKey: ['networks'] });
    },
  });
  return (
    <Page title="Networks">
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="new bridge network name" />
        <button disabled={!name || create.isPending}>Create</button>
      </form>
      <ErrorBox error={create.error ?? q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Driver</th>
              <th>Subnets</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.networks.map((n) => (
              <tr key={n.id}>
                <td>
                  {n.name} {n.internal && <span className="small muted">(internal)</span>}
                </td>
                <td>{n.driver}</td>
                <td className="small mono">{n.subnets.join(', ')}</td>
                <td className="row-actions">
                  {!['bridge', 'host', 'none'].includes(n.name) && (
                    <ActionButton label="Remove" confirm={`Remove network ${n.name}?`} run={() => del(`/api/networks/${n.id}`)} invalidate={[['networks']]} />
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
