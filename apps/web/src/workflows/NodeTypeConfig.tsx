import { PlusIcon, TrashIcon } from '@radix-ui/react-icons';
import { Button } from '../components/ui';
import {
  JsonField,
  NumberInput,
  ScalarInput,
  SelectInput,
  TextArea,
  TextInput,
  stringValue,
  numberValue,
} from './configFields';
import { HttpNodeConfig } from './HttpNodeConfig';
import type { FlowNode } from './model';
import { WebhookTriggerConfig } from './WebhookTriggerConfig';

type Props = {
  node: FlowNode;
  workflowId: string;
  orgId: string;
  canManageWebhook: boolean;
  canRotateWebhook: boolean;
  onChange: (config: Record<string, unknown>) => void;
  onInvalid: (key: string, invalid: boolean) => void;
};
type Rule = {
  left: string | number | boolean | null;
  op: string;
  right?: string | number | boolean | null;
};

export function NodeTypeConfig({
  node,
  workflowId,
  orgId,
  canManageWebhook,
  canRotateWebhook,
  onChange,
  onInvalid,
}: Props) {
  const { nodeType, config } = node.data;
  const set = (key: string, value: unknown) => onChange({ ...config, [key]: value });
  if (nodeType === 'trigger.manual')
    return (
      <p className="workflow-config-note">
        Manual runs will be available when the Phase 07 execution API ships. This trigger has no
        additional settings.
      </p>
    );
  if (nodeType === 'trigger.webhook')
    return (
      <WebhookTriggerConfig
        orgId={orgId}
        workflowId={workflowId}
        canManage={canManageWebhook}
        canRotate={canRotateWebhook}
      />
    );
  if (nodeType === 'trigger.schedule')
    return (
      <>
        <TextInput
          label="Cron schedule"
          value={stringValue(config.cron)}
          placeholder="0 9 * * MON-FRI"
          onChange={(value) => set('cron', value)}
          hint="Five fields, minute granularity."
        />
        <TextInput
          label="Time zone"
          value={stringValue(config.timezone, 'UTC')}
          placeholder="Asia/Kolkata"
          onChange={(value) => set('timezone', value)}
          hint="Use an IANA time zone."
        />
      </>
    );
  if (nodeType === 'action.http')
    return <HttpNodeConfig config={config} onChange={onChange} onInvalid={onInvalid} />;
  if (nodeType === 'ai.agent')
    return (
      <>
        <TextInput
          label="Agent ID"
          value={stringValue(config.agentId)}
          placeholder="Agent object ID"
          onChange={(value) => set('agentId', value)}
          hint="Enter an agent ID from this organization. A searchable picker requires the Agent API."
        />
        <TextArea
          label="Prompt"
          value={stringValue(config.prompt)}
          onChange={(value) => set('prompt', value)}
          rows={7}
          hint="You can reference upstream data with {{ nodes.<id>.output.<path> }}."
        />
      </>
    );
  if (nodeType === 'logic.condition') return <ConditionConfig config={config} set={set} />;
  if (nodeType === 'logic.delay')
    return (
      <NumberInput
        label="Delay (milliseconds)"
        value={numberValue(config.durationMs, 60_000)}
        min={1000}
        max={2_592_000_000}
        step={1000}
        onChange={(value) => set('durationMs', value)}
        hint="Between 1 second and 30 days."
      />
    );
  if (nodeType === 'human.approval')
    return (
      <>
        <TextInput
          label="Approval title"
          value={stringValue(config.title)}
          onChange={(value) => set('title', value)}
        />
        <TextArea
          label="Instructions"
          value={stringValue(config.instructions)}
          onChange={(value) => set('instructions', value)}
          rows={5}
        />
        <NumberInput
          label="Expires after (milliseconds)"
          value={numberValue(config.expiresInMs, 604_800_000)}
          min={60_000}
          max={2_592_000_000}
          step={60_000}
          onChange={(value) => set('expiresInMs', value)}
          hint="Between 1 minute and 30 days. Expiry follows the rejected branch."
        />
      </>
    );
  return (
    <JsonField
      label="Output value"
      fieldKey="output.value"
      value={config.value}
      onChange={(value) => set('value', value)}
      onValidityChange={onInvalid}
      hint="Valid JSON, including strings, numbers, booleans, arrays or objects."
    />
  );
}

function ConditionConfig({
  config,
  set,
}: {
  config: Record<string, unknown>;
  set: (key: string, value: unknown) => void;
}) {
  const rules = (
    Array.isArray(config.rules) ? config.rules : [{ left: '', op: 'eq', right: '' }]
  ) as Rule[];
  const updateRule = (index: number, patch: Partial<Rule>) =>
    set(
      'rules',
      rules.map((rule, row) => (row === index ? { ...rule, ...patch } : rule)),
    );
  return (
    <>
      <SelectInput
        label="Match"
        value={stringValue(config.match, 'all')}
        options={[
          { value: 'all', label: 'All rules' },
          { value: 'any', label: 'Any rule' },
        ]}
        onChange={(value) => set('match', value)}
      />
      <section className="workflow-config-repeat">
        <header>
          <h3>Rules</h3>
          <Button
            type="button"
            variant="quiet"
            leading={<PlusIcon />}
            onClick={() => set('rules', [...rules, { left: '', op: 'eq', right: '' }])}
          >
            Add rule
          </Button>
        </header>
        {rules.map((rule, index) => (
          <div className="condition-rule" key={index}>
            <ScalarInput
              label="Left value or template"
              value={rule.left}
              onChange={(value) => updateRule(index, { left: value })}
              hint="Use a string template or a JSON scalar."
            />
            <SelectInput
              label="Operator"
              value={rule.op}
              options={(
                [
                  ['eq', 'equals'],
                  ['neq', 'does not equal'],
                  ['gt', 'greater than'],
                  ['gte', 'at least'],
                  ['lt', 'less than'],
                  ['lte', 'at most'],
                  ['contains', 'contains'],
                  ['not_contains', 'does not contain'],
                  ['starts_with', 'starts with'],
                  ['ends_with', 'ends with'],
                  ['exists', 'exists'],
                  ['not_exists', 'does not exist'],
                ] as [string, string][]
              ).map(([value, label]) => ({ value, label }))}
              onChange={(op) =>
                updateRule(index, {
                  op,
                  ...(op === 'exists' || op === 'not_exists' ? { right: undefined } : {}),
                })
              }
            />
            {rule.op !== 'exists' && rule.op !== 'not_exists' && (
              <ScalarInput
                label="Right value"
                value={rule.right ?? null}
                onChange={(value) => updateRule(index, { right: value })}
              />
            )}
            <button
              className="workflow-remove-row"
              type="button"
              aria-label={`Remove condition ${index + 1}`}
              disabled={rules.length === 1}
              onClick={() =>
                set(
                  'rules',
                  rules.filter((_, row) => row !== index),
                )
              }
            >
              <TrashIcon />
            </button>
          </div>
        ))}
        <p className="workflow-config-note">
          Connect the True and False handles to separate branches.
        </p>
      </section>
    </>
  );
}
