import type { WorkflowIssue, WorkflowValidationDto } from '@flowforge/shared';

export function ValidationResults({ result }: { result: WorkflowValidationDto }) {
  return (
    <section
      className={`workflow-validation-results${result.valid ? ' validation-valid' : ' validation-invalid'}`}
      aria-live="polite"
    >
      <strong>
        {result.valid
          ? 'Workflow is valid'
          : `Found ${result.errors.length} issue${result.errors.length === 1 ? '' : 's'}`}
      </strong>
      {result.valid ? (
        <span>{result.stages?.length ?? 0} execution stages</span>
      ) : (
        <ul>
          {result.errors.map((issue: WorkflowIssue, index) => (
            <li key={`${issue.nodeId ?? issue.edgeId ?? 'workflow'}-${index}`}>
              <b>
                {issue.nodeId
                  ? `Node ${issue.nodeId}`
                  : issue.edgeId
                    ? `Connection ${issue.edgeId}`
                    : 'Workflow'}
              </b>
              {issue.path && ` · ${issue.path}`}: {issue.message}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
