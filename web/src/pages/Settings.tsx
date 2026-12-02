import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { post } from '../api';
import { CopyBlock, ErrorBox, Page } from '../components/ui';

export function SettingsPage() {
  const qc = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const m = useMutation({
    mutationFn: () => post('/api/auth/password', { currentPassword: current, newPassword: next }),
    onSuccess: () => qc.invalidateQueries(),
  });
  return (
    <Page title="Settings">
      <section className="card narrow">
        <h2>Change admin password</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            m.mutate();
          }}
        >
          <label>
            Current password
            <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
          </label>
          <label>
            New password
            <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required />
          </label>
          <ErrorBox error={m.error} />
          <button className="primary" disabled={m.isPending}>
            Change password
          </button>
        </form>
      </section>
      <section>
        <h2>API reference</h2>
        <p>
          OpenAPI document: <a href="/api/openapi.json">/api/openapi.json</a>
        </p>
        <h2>MCP</h2>
        <p className="muted">Connect an LLM client to the MCP endpoint with an API key (read keys get read-only tools).</p>
        <CopyBlock text={`${window.location.origin}/mcp`} />
      </section>
    </Page>
  );
}
