import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { post } from '../api';
import { ErrorBox } from '../components/ui';

export function LoginPage({ setup }: { setup: boolean }) {
  const qc = useQueryClient();
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const m = useMutation({
    mutationFn: () => {
      if (setup && password !== confirm) throw new Error('Passwords do not match');
      return setup ? post('/api/auth/setup', { username, password, setupToken }) : post('/api/auth/login', { username, password });
    },
    onSuccess: () => qc.invalidateQueries(),
  });

  return (
    <div className="login">
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          m.mutate();
        }}
      >
        <h1>
          <img src="/favicon.svg" alt="" /> DockFu
        </h1>
        <p className="muted">{setup ? 'Create the admin account to finish setup.' : 'Docker management without the bloat.'}</p>
        {setup && (
          <label>
            Setup token
            <input value={setupToken} onChange={(e) => setSetupToken(e.target.value)} autoComplete="off" required />
            <span className="muted">Printed in DockFu's log at startup: docker logs dockfu</span>
          </label>
        )}
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={setup ? 'new-password' : 'current-password'}
            required
          />
        </label>
        {setup && (
          <label>
            Confirm password
            <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
          </label>
        )}
        <ErrorBox error={m.error} />
        <button className="primary" disabled={m.isPending}>
          {setup ? 'Create admin' : 'Log in'}
        </button>
      </form>
    </div>
  );
}
