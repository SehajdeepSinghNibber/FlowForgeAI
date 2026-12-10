import { useEffect, useState } from 'react';
import type { WebhookConfigDto, WebhookSecretDto } from '@flowforge/shared';
import { useAuth } from '../auth/AuthProvider';
import { Alert, Button, Spinner } from '../components/ui';
import { ApiError, errorMessage } from '../lib/api';

export function WebhookTriggerConfig({
  orgId,
  workflowId,
  canManage,
  canRotate,
}: {
  orgId: string;
  workflowId: string;
  canManage: boolean;
  canRotate: boolean;
}) {
  const { request } = useAuth();
  const [config, setConfig] = useState<WebhookConfigDto | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const path = `/orgs/${orgId}/workflows/${workflowId}/webhook`;

  useEffect(() => {
    if (!canManage) return;
    let active = true;
    void request<WebhookConfigDto>(path)
      .then((result) => {
        if (!active) return;
        setConfig(result);
        setError(null);
      })
      .catch((loadError: unknown) => {
        if (!active) return;
        if (loadError instanceof ApiError && loadError.status === 404) {
          setConfig(null);
          setError(null);
        } else setError(errorMessage(loadError, 'Could not load webhook configuration.'));
      })
      .finally(() => {
        if (active) setLoadedPath(path);
      });
    return () => {
      active = false;
    };
  }, [canManage, path, request]);

  async function createOrRotate(rotate = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    setSecret(null);
    try {
      const result = await request<WebhookSecretDto>(rotate ? `${path}/rotate-secret` : path, {
        method: 'POST',
        body: '{}',
      });
      setConfig(result);
      setSecret(result.secret);
      setNotice(
        rotate
          ? 'Signing secret rotated. The previous secret is no longer valid.'
          : 'Webhook endpoint created. Copy the signing secret now; it cannot be shown again.',
      );
    } catch (createError) {
      setError(errorMessage(createError, 'Could not update webhook configuration.'));
    } finally {
      setBusy(false);
    }
  }

  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(`${label} copied.`);
    } catch {
      setError(
        `Clipboard access is unavailable. Select and copy the ${label.toLowerCase()} manually.`,
      );
    }
  }

  return (
    <section className="webhook-config">
      <div className="webhook-config-heading">
        <strong>Webhook endpoint</strong>
        <span className={`workflow-list-status${config?.isEnabled ? ' is-active' : ''}`}>
          <i />
          {config ? (config.isEnabled ? 'Enabled' : 'Created') : 'Not configured'}
        </span>
      </div>
      {!canManage ? (
        <p className="workflow-config-note">
          Developer or admin access is required to view or manage webhook credentials.
        </p>
      ) : loadedPath !== path ? (
        <Spinner label="Loading webhook configuration" />
      ) : config ? (
        <>
          <label className="workflow-config-field">
            <span>Webhook URL</span>
            <input readOnly value={config.url} />
          </label>
          <Button
            variant="secondary"
            type="button"
            onClick={() => void copy('Webhook URL', config.url)}
          >
            Copy URL
          </Button>
          {secret ? (
            <>
              <label className="workflow-config-field">
                <span>Signing secret · shown once</span>
                <textarea readOnly rows={3} value={secret} />
              </label>
              <Button
                variant="secondary"
                type="button"
                onClick={() => void copy('Signing secret', secret)}
              >
                Copy signing secret
              </Button>
            </>
          ) : (
            <p className="workflow-config-note">
              Current secret ends in <code>{config.secretHint}</code>. The backend will not return
              it again.
            </p>
          )}
          {canRotate && (
            <Button
              variant="secondary"
              type="button"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    'Rotate the webhook signing secret? The current secret will stop working immediately.',
                  )
                )
                  void createOrRotate(true);
              }}
            >
              {busy ? 'Rotating…' : 'Rotate signing secret'}
            </Button>
          )}
        </>
      ) : (
        <>
          <p className="workflow-config-note">
            Create a signed endpoint for external events. The URL and secret are stored separately
            from the workflow draft.
          </p>
          <Button type="button" disabled={busy} onClick={() => void createOrRotate()}>
            {busy ? 'Creating…' : 'Create webhook endpoint'}
          </Button>
        </>
      )}
      {notice && (
        <p className="workflow-webhook-notice" role="status">
          {notice}
        </p>
      )}
      {error && <Alert>{error}</Alert>}
      <p className="workflow-config-note">
        The endpoint starts accepting events when the Phase 07 execution engine is available.
      </p>
    </section>
  );
}
