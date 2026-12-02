import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { Deployment, DeploymentLog } from '../api';

export function Page({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="page">
      <header className="page-header">
        <h1>{title}</h1>
        <div className="actions">{actions}</div>
      </header>
      {children}
    </div>
  );
}

export function ErrorBox({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="error-box">{error instanceof Error ? error.message : String(error)}</div>;
}

export function Loading() {
  return <div className="muted">Loading…</div>;
}

const STATE_CLASS: Record<string, string> = {
  running: 'ok',
  healthy: 'ok',
  succeeded: 'ok',
  exited: 'off',
  created: 'off',
  dead: 'bad',
  unhealthy: 'bad',
  failed: 'bad',
  restarting: 'warn',
  starting: 'warn',
  paused: 'warn',
  queued: 'warn',
  running_job: 'info',
};

export function Badge({ value, kind }: { value: string; kind?: string }) {
  return <span className={`badge ${kind ?? STATE_CLASS[value] ?? 'off'}`}>{value}</span>;
}

export function DeploymentBadge({ d }: { d: Pick<Deployment, 'status'> }) {
  return <Badge value={d.status} kind={d.status === 'running' ? 'info' : undefined} />;
}

/** Button that runs a mutation, invalidates queries, and shows errors inline. */
export function ActionButton({
  label,
  run,
  invalidate = [],
  confirm,
  variant,
  onDone,
}: {
  label: string;
  run: () => Promise<unknown>;
  invalidate?: QueryKey[];
  confirm?: string;
  variant?: 'primary' | 'danger';
  onDone?: (result: unknown) => void;
}) {
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: run,
    onSuccess: async (result) => {
      await Promise.all(invalidate.map((k) => qc.invalidateQueries({ queryKey: k })));
      onDone?.(result);
    },
  });
  return (
    <span className="action-button">
      <button
        className={variant}
        disabled={m.isPending}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          m.mutate();
        }}
      >
        {m.isPending ? `${label}…` : label}
      </button>
      {m.error ? <span className="inline-error" title={m.error.message}>{m.error.message}</span> : null}
    </span>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <header>
          <h2>{title}</h2>
          <button className="link" onClick={onClose}>
            ✕
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

/** Live-tails an SSE endpoint into a scrolling log box. */
export function LogStream({ url, format }: { url: string; format: 'container' | 'deployment' }) {
  const [lines, setLines] = useState<string[]>([]);
  const [ended, setEnded] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    setLines([]);
    setEnded(false);
    const es = new EventSource(url);
    es.addEventListener('log', (e) => {
      const data = JSON.parse((e as MessageEvent<string>).data) as { text: string } | DeploymentLog;
      const add = format === 'container' ? (data as { text: string }).text.replace(/\n$/, '').split('\n') : [(data as DeploymentLog).line];
      setLines((prev) => [...prev, ...add].slice(-5000));
    });
    const finish = () => {
      setEnded(true);
      es.close();
    };
    es.addEventListener('done', finish);
    es.addEventListener('end', finish);
    es.onerror = finish;
    return () => es.close();
  }, [url, format]);

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);

  return (
    <div>
      <pre
        className="logs"
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
        }}
      >
        {lines.join('\n')}
      </pre>
      <div className="muted small">{ended ? 'Stream ended' : 'Live'} · {lines.length} lines</div>
    </div>
  );
}

export function DeploymentTable({ deployments, showTarget = true }: { deployments: Deployment[]; showTarget?: boolean }) {
  if (!deployments.length) return <div className="muted">No deployments yet.</div>;
  return (
    <table>
      <thead>
        <tr>
          <th>#</th>
          {showTarget && <th>Target</th>}
          <th>Action</th>
          <th>Rev</th>
          <th>Status</th>
          <th>By</th>
          <th>When</th>
        </tr>
      </thead>
      <tbody>
        {deployments.map((d) => (
          <tr key={d.id}>
            <td>
              <Link to={`/deployments/${d.id}`}>{d.id}</Link>
            </td>
            {showTarget && (
              <td>
                <Link to={`/${d.targetType}s/${d.targetName}`}>{d.targetName}</Link> <span className="muted small">{d.targetType}</span>
              </td>
            )}
            <td>{d.action}</td>
            <td>{d.revision ?? '—'}</td>
            <td>
              <DeploymentBadge d={d} />
              {d.error && <div className="small bad-text">{d.error}</div>}
            </td>
            <td className="small">{d.triggeredBy}</td>
            <td className="small">{new Date(d.createdAt).toLocaleString()}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * Copies text to the clipboard. The Clipboard API only exists on secure pages (https or
 * localhost); DockFu is often served over plain http on a LAN, where the older execCommand
 * copy still works. Returns false when neither could copy.
 */
async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(area);
  }
}

export function CopyBlock({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const codeRef = useRef<HTMLElement>(null);
  const selectText = () => {
    const el = codeRef.current;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  return (
    <div className="copy-block">
      <code ref={codeRef}>{text}</code>
      <button
        onClick={() => {
          copyText(text).then(
            (ok) => {
              if (!ok) selectText();
              setState(ok ? 'copied' : 'manual');
            },
            () => {
              selectText();
              setState('manual');
            },
          );
        }}
      >
        {state === 'copied' ? 'Copied' : 'Copy'}
      </button>
      {state === 'manual' && <span className="warn-text small">Copy blocked by the browser: text selected, press ⌘C / Ctrl+C</span>}
    </div>
  );
}
