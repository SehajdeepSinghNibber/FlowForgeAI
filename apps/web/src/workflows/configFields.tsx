import { useState } from 'react';

export function ConfigField({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="workflow-config-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function TextInput({
  label,
  value,
  onChange,
  hint,
  type = 'text',
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  type?: string;
  placeholder?: string;
}) {
  return (
    <ConfigField label={label} hint={hint}>
      <input
        type={type}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
    </ConfigField>
  );
}

export function NumberInput({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  hint,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  hint?: string;
}) {
  return (
    <ConfigField label={label} hint={hint}>
      <input
        type="number"
        value={Number.isFinite(value) ? value : ''}
        min={min}
        max={max}
        step={step}
        onChange={(event) => onChange(event.target.value === '' ? 0 : Number(event.target.value))}
      />
    </ConfigField>
  );
}

export function SelectInput({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <ConfigField label={label} hint={hint}>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </ConfigField>
  );
}

export function ScalarInput({
  label,
  value,
  onChange,
  hint,
}: {
  label: string;
  value: string | number | boolean | null;
  onChange: (value: string | number | boolean | null) => void;
  hint?: string;
}) {
  const kind = value === null ? 'null' : typeof value;
  return (
    <div className="workflow-scalar-field">
      <SelectInput
        label={`${label} type`}
        value={kind}
        options={[
          { value: 'string', label: 'Text' },
          { value: 'number', label: 'Number' },
          { value: 'boolean', label: 'Boolean' },
          { value: 'null', label: 'Null' },
        ]}
        onChange={(nextKind) => {
          if (nextKind === 'number') onChange(typeof value === 'number' ? value : 0);
          else if (nextKind === 'boolean') onChange(typeof value === 'boolean' ? value : false);
          else if (nextKind === 'null') onChange(null);
          else onChange(typeof value === 'string' ? value : '');
        }}
      />
      {kind === 'string' && (
        <TextInput label={label} value={value as string} onChange={onChange} hint={hint} />
      )}
      {kind === 'number' && (
        <NumberInput label={label} value={value as number} onChange={onChange} hint={hint} />
      )}
      {kind === 'boolean' && (
        <SelectInput
          label={label}
          value={String(value)}
          options={[
            { value: 'true', label: 'True' },
            { value: 'false', label: 'False' },
          ]}
          onChange={(next) => onChange(next === 'true')}
          hint={hint}
        />
      )}
      {kind === 'null' && <p className="workflow-config-note">This value is null.</p>}
    </div>
  );
}

export function TextArea({
  label,
  value,
  onChange,
  hint,
  rows = 4,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  rows?: number;
  placeholder?: string;
}) {
  return (
    <ConfigField label={label} hint={hint}>
      <textarea
        value={value}
        onChange={(event) => onChange(event.target.value)}
        rows={rows}
        placeholder={placeholder}
      />
    </ConfigField>
  );
}

export function JsonField({
  label,
  value,
  onChange,
  onValidityChange,
  fieldKey,
  hint,
}: {
  label: string;
  value: unknown;
  onChange: (value: unknown) => void;
  onValidityChange: (key: string, invalid: boolean) => void;
  fieldKey: string;
  hint?: string;
}) {
  const [draftText, setDraftText] = useState<string | null>(null);
  const [error, setError] = useState('');
  const text = draftText ?? formatJson(value);
  return (
    <ConfigField label={label} hint={error || hint}>
      <textarea
        className={error ? 'config-json-invalid' : ''}
        value={text}
        rows={7}
        spellCheck={false}
        onChange={(event) => {
          const next = event.target.value;
          setDraftText(next);
          try {
            const parsed = JSON.parse(next) as unknown;
            setDraftText(null);
            setError('');
            onValidityChange(fieldKey, false);
            onChange(parsed);
          } catch {
            setError('Enter valid JSON before saving.');
            onValidityChange(fieldKey, true);
          }
        }}
      />
    </ConfigField>
  );
}

export function formatJson(value: unknown) {
  try {
    return JSON.stringify(value ?? null, null, 2);
  } catch {
    return 'null';
  }
}

export function stringValue(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}
export function numberValue(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
