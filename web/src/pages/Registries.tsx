import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, post, type Registry } from '../api';
import { ActionButton, ErrorBox, Loading, Page } from '../components/ui';

export function RegistriesPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['registries'], queryFn: () => get<{ registries: Registry[] }>('/api/registries') });
  const blank = { name: '', server: '', username: '', password: '' };
  const [form, setForm] = useState(blank);
  const create = useMutation({
    mutationFn: () => post('/api/registries', form),
    onSuccess: () => {
      setForm(blank);
      return qc.invalidateQueries({ queryKey: ['registries'] });
    },
  });
  return (
    <Page title="Registries">
      <p className="muted">
        Credentials for private registries. They are used automatically when an image's host matches the server (e.g. <code>ghcr.io/me/app</code>
        ), or when an app names the registry explicitly. Passwords are encrypted at rest.
      </p>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="name" />
        <input value={form.server} onChange={(e) => setForm({ ...form, server: e.target.value })} placeholder="server, e.g. ghcr.io" />
        <input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} placeholder="username" />
        <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} placeholder="password / token" />
        <button className="primary" disabled={create.isPending || !form.name || !form.server}>
          Add
        </button>
      </form>
      <ErrorBox error={create.error ?? q.error} />
      {q.isPending ? (
        <Loading />
      ) : (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Server</th>
              <th>Username</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.registries.map((r) => (
              <tr key={r.id}>
                <td>{r.name}</td>
                <td className="mono small">{r.server}</td>
                <td>{r.username}</td>
                <td className="row-actions">
                  <ActionButton label="Delete" confirm={`Delete registry ${r.name}?`} run={() => del(`/api/registries/${r.id}`)} invalidate={[['registries']]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}
