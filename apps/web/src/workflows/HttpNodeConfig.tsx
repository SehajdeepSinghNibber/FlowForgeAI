import { useState } from 'react';
import { PlusIcon, TrashIcon } from '@radix-ui/react-icons';
import { Button } from '../components/ui';
import { JsonField, SelectInput, TextArea, TextInput } from './configFields';
import { objectConfig, stringValue } from './model';

type Pair = { name: string; value: string };
type HttpConfigProps = {
  config: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
  onInvalid: (key: string, invalid: boolean) => void;
};

export function HttpNodeConfig({ config, onChange, onInvalid }: HttpConfigProps) {
  const body = objectConfig(config.body);
  const [integrationId, setIntegrationId] = useState(stringValue(config.integrationId));
  const update = (key: string, value: unknown) => onChange({ ...config, [key]: value });
  const rows = (key: 'headers' | 'query') =>
    Array.isArray(config[key]) ? (config[key] as Pair[]) : [];
  const setRows = (key: 'headers' | 'query', list: Pair[]) => update(key, list);
  return (
    <>
      <div className="workflow-config-grid">
        <SelectInput
          label="Method"
          value={stringValue(config.method, 'GET')}
          options={['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].map((value) => ({
            value,
            label: value,
          }))}
          onChange={(value) => update('method', value)}
        />
        <TextInput
          label="Request URL"
          value={stringValue(config.url)}
          placeholder="https://api.example.com/v1/items"
          onChange={(value) => update('url', value)}
        />
      </div>
      <KeyValueEditor
        title="Headers"
        rows={rows('headers')}
        onChange={(list) => setRows('headers', list)}
        keyLabel="Header"
      />
      <KeyValueEditor
        title="Query parameters"
        rows={rows('query')}
        onChange={(list) => setRows('query', list)}
        keyLabel="Parameter"
      />
      <SelectInput
        label="Request body"
        value={stringValue(body.type, 'none')}
        options={[
          { value: 'none', label: 'No body' },
          { value: 'json', label: 'JSON' },
          { value: 'text', label: 'Text' },
        ]}
        onChange={(type) =>
          update(
            'body',
            type === 'none'
              ? { type }
              : type === 'json'
                ? { type, value: null }
                : { type, contentType: 'text/plain', value: '' },
          )
        }
      />
      {body.type === 'json' && (
        <JsonField
          label="JSON body"
          fieldKey="body"
          value={body.value}
          onChange={(value) => update('body', { ...body, value })}
          onValidityChange={onInvalid}
        />
      )}
      {body.type === 'text' && (
        <TextArea
          label="Text body"
          value={stringValue(body.value)}
          onChange={(value) => update('body', { ...body, value })}
          rows={6}
        />
      )}
      {body.type === 'text' && (
        <TextInput
          label="Content type"
          value={stringValue(body.contentType, 'text/plain')}
          onChange={(value) => update('body', { ...body, contentType: value })}
        />
      )}
      <TextInput
        label="Integration ID"
        value={integrationId}
        hint="Optional. Authentication secrets stay in an integration and never in workflow JSON."
        placeholder="Workspace integration ID"
        onChange={(value) => {
          setIntegrationId(value);
          update('integrationId', value || undefined);
        }}
      />
      <label className="workflow-config-check">
        <input
          type="checkbox"
          checked={config.failOnErrorStatus !== false}
          onChange={(event) => update('failOnErrorStatus', event.target.checked)}
        />
        <span>Fail on 4xx and 5xx responses</span>
      </label>
      <p className="workflow-config-note">
        Credentials cannot be entered as request headers. Configure them in an integration.
      </p>
    </>
  );
}

function KeyValueEditor({
  title,
  rows,
  onChange,
  keyLabel,
}: {
  title: string;
  rows: Pair[];
  onChange: (rows: Pair[]) => void;
  keyLabel: string;
}) {
  return (
    <section className="workflow-config-repeat">
      <header>
        <h3>{title}</h3>
        <Button
          variant="quiet"
          type="button"
          leading={<PlusIcon />}
          onClick={() => onChange([...rows, { name: '', value: '' }])}
        >
          Add
        </Button>
      </header>
      {rows.length === 0 && <p className="workflow-config-note">No {title.toLowerCase()} added.</p>}
      {rows.map((row, index) => (
        <div className="workflow-pair-row" key={`${title}-${index}`}>
          <label>
            <span>{keyLabel}</span>
            <input
              value={row.name}
              onChange={(event) =>
                onChange(
                  rows.map((item, rowIndex) =>
                    rowIndex === index ? { ...item, name: event.target.value } : item,
                  ),
                )
              }
            />
          </label>
          <label>
            <span>Value</span>
            <input
              value={row.value}
              onChange={(event) =>
                onChange(
                  rows.map((item, rowIndex) =>
                    rowIndex === index ? { ...item, value: event.target.value } : item,
                  ),
                )
              }
            />
          </label>
          <button
            className="workflow-remove-row"
            type="button"
            aria-label={`Remove ${title} row ${index + 1}`}
            onClick={() => onChange(rows.filter((_, rowIndex) => rowIndex !== index))}
          >
            <TrashIcon />
          </button>
        </div>
      ))}
    </section>
  );
}
