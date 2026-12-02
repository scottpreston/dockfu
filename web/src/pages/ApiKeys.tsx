import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post, del, timeAgo, type ApiKey } from '../api';
import { ActionButton, Badge, CopyBlock, ErrorBox, Loading, Modal, Page } from '../components/ui';

export function ApiKeysPage() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['apikeys'], queryFn: () => get<{ apiKeys: ApiKey[] }>('/api/apikeys') });
  const [name, setName] = useState('');
  const [scope, setScope] = useState<'read' | 'write'>('write');
  const [shown, setShown] = useState<{ name: string; key: string } | null>(null);
  const create = useMutation({
    mutationFn: () => post<{ key: string; apiKey: ApiKey }>('/api/apikeys', { name, scope }),
    onSuccess: async (r) => {
      setShown({ name: r.apiKey.name, key: r.key });
      setName('');
      await qc.invalidateQueries({ queryKey: ['apikeys'] });
    },
  });

  return (
    <Page title="API Keys">
      <p className="muted">
        Send keys in the <code>X-API-Key</code> header (or <code>Authorization: Bearer</code>). Read keys can only view; write keys can deploy and
        change things. Keys can never manage other keys.
      </p>
      <form
        className="inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="key name, e.g. jenkins" />
        <select value={scope} onChange={(e) => setScope(e.target.value as 'read' | 'write')}>
          <option value="write">write</option>
          <option value="read">read</option>
        </select>
        <button className="primary" disabled={!name || create.isPending}>
          Create key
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
              <th>Key</th>
              <th>Scope</th>
              <th>Last used</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data?.apiKeys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td className="mono small">{k.prefix}…</td>
                <td>{k.scope}</td>
                <td className="small">{k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'never'}</td>
                <td>{k.revokedAt ? <Badge value="revoked" kind="bad" /> : <Badge value="active" kind="ok" />}</td>
                <td className="row-actions">
                  <ActionButton
                    label="Regenerate"
                    confirm={`Regenerate "${k.name}"? The current key stops working immediately.`}
                    run={() => post<{ key: string }>(`/api/apikeys/${k.id}/regenerate`)}
                    invalidate={[['apikeys']]}
                    onDone={(r) => setShown({ name: k.name, key: (r as { key: string }).key })}
                  />
                  {!k.revokedAt && (
                    <ActionButton
                      label="Revoke"
                      variant="danger"
                      confirm={`Revoke "${k.name}"?`}
                      run={() => del(`/api/apikeys/${k.id}`)}
                      invalidate={[['apikeys']]}
                    />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {shown && (
        <Modal title={`API key "${shown.name}"`} onClose={() => setShown(null)}>
          <p>Copy this key now — it will not be shown again.</p>
          <CopyBlock text={shown.key} />
          <h3>Use it from Jenkins</h3>
          <CopyBlock text={`curl --fail -X POST -H "X-API-Key: ${shown.key}" "${window.location.origin}/api/apps/<app>/redeploy?wait=true"`} />
          <h3>Use it from Claude Code (MCP)</h3>
          <CopyBlock text={`claude mcp add --transport http dockfu ${window.location.origin}/mcp --header "X-API-Key: ${shown.key}"`} />
        </Modal>
      )}
    </Page>
  );
}
