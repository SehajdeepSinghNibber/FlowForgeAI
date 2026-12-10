import {
  ActivityLogIcon,
  BarChartIcon,
  ClockIcon,
  GitHubLogoIcon,
  LayersIcon,
  MagnifyingGlassIcon,
  PlusIcon,
  TokensIcon,
} from '@radix-ui/react-icons';
import { Link } from 'react-router-dom';
import { PageHeader } from '../components/ui';

type ModuleName = 'workflows' | 'agents' | 'integrations' | 'executions' | 'usage';

const modules: Record<
  ModuleName,
  {
    title: string;
    eyebrow: string;
    description: string;
    phase: string;
    icon: typeof LayersIcon;
    action: string;
    intro: string;
    bullets: string[];
    columns: string[];
    searchLabel: string;
  }
> = {
  workflows: {
    title: 'Workflows',
    eyebrow: 'BUILD',
    description: 'Design, publish, and manage automation across your organization.',
    phase: 'Phase 05',
    icon: LayersIcon,
    action: 'New workflow',
    intro: 'Workflow management is being built next.',
    bullets: [
      'Visual workflow editor',
      'Drafts and published versions',
      'Manual, scheduled, and webhook triggers',
    ],
    columns: ['Workflow', 'Status', 'Workspace', 'Last updated'],
    searchLabel: 'Search workflows',
  },
  agents: {
    title: 'Agents',
    eyebrow: 'BUILD',
    description: 'Configure focused AI agents with clear instructions and controlled tools.',
    phase: 'Phase 08',
    icon: TokensIcon,
    action: 'New agent',
    intro: 'Agent Studio is planned after the execution engine.',
    bullets: [
      'Model and instruction settings',
      'Tool permissions and approvals',
      'Execution and token limits',
    ],
    columns: ['Agent', 'Model', 'Tools', 'Updated'],
    searchLabel: 'Search agents',
  },
  integrations: {
    title: 'Integrations',
    eyebrow: 'CONNECT',
    description: 'Manage organization-scoped connections to the tools your team uses.',
    phase: 'Phase 10',
    icon: GitHubLogoIcon,
    action: 'Connect integration',
    intro: 'Integration management is not available in the API yet.',
    bullets: [
      'GitHub and Slack connections',
      'Encrypted organization credentials',
      'Connection health and audit history',
    ],
    columns: [],
    searchLabel: 'Search integrations',
  },
  executions: {
    title: 'Execution history',
    eyebrow: 'OPERATE',
    description: 'Inspect workflow runs, outcomes, and step-level activity.',
    phase: 'Phase 07',
    icon: ActivityLogIcon,
    action: 'Run workflow',
    intro: 'Execution records will appear after the workflow engine is available.',
    bullets: [
      'Live run status and event history',
      'Node-level logs and outputs',
      'Retry and recovery controls',
    ],
    columns: ['Workflow', 'Status', 'Started', 'Duration'],
    searchLabel: 'Search executions',
  },
  usage: {
    title: 'Usage & billing',
    eyebrow: 'MANAGE',
    description: 'Understand plan limits, execution usage, and token consumption.',
    phase: 'Phase 11',
    icon: BarChartIcon,
    action: 'View plans',
    intro: 'Usage and billing data is not available in the API yet.',
    bullets: [
      'Execution and token usage',
      'Organization quotas and plan limits',
      'Razorpay checkout in test mode only',
    ],
    columns: [],
    searchLabel: 'Search billing history',
  },
};

function EmptyListing({ item }: { item: (typeof modules)[ModuleName] }) {
  const Icon = item.icon;
  return (
    <section className="resource-list-panel">
      <div className="resource-list-toolbar">
        <label className="resource-search">
          <MagnifyingGlassIcon />
          <input
            type="search"
            aria-label={item.searchLabel}
            placeholder={item.searchLabel}
            disabled
          />
        </label>
        <button className="button button-secondary resource-filter" disabled>
          All statuses
        </button>
        <span className="api-unavailable">
          <span />
          API unavailable
        </span>
      </div>
      <div className="resource-table-head">
        {item.columns.map((column) => (
          <span key={column}>{column}</span>
        ))}
      </div>
      <div className="resource-list-empty">
        <span className="resource-empty-icon">
          <Icon />
        </span>
        <h2>List data isn’t available yet</h2>
        <p>
          {item.title} records will load here when the {item.phase} API is implemented.
        </p>
        <span className="empty-phase-label">
          <ClockIcon /> Planned for {item.phase}
        </span>
      </div>
    </section>
  );
}

function IntegrationCatalog() {
  const services = [
    { name: 'GitHub', detail: 'Repositories, pull requests, and events', mark: <GitHubLogoIcon /> },
    {
      name: 'Slack',
      detail: 'Team messages and workflow updates',
      mark: <span className="slack-mark">#</span>,
    },
    {
      name: 'Custom API',
      detail: 'Connect a service with scoped credentials',
      mark: <span className="api-mark">API</span>,
    },
  ];
  return (
    <div className="integration-catalog">
      {services.map((service) => (
        <article className="integration-card" key={service.name}>
          <span className="integration-card-icon">{service.mark}</span>
          <div className="integration-card-copy">
            <h3>{service.name}</h3>
            <p>{service.detail}</p>
          </div>
          <span className="integration-planned">Planned</span>
          <button
            className="button button-secondary integration-connect"
            disabled
            title="Integration API planned for Phase 10"
          >
            Connect
          </button>
        </article>
      ))}
    </div>
  );
}

function BillingEmpty() {
  return (
    <div className="billing-placeholder-grid">
      <section className="billing-placeholder">
        <span className="billing-placeholder-label">CURRENT PLAN</span>
        <strong>Plan information unavailable</strong>
        <p>Plan details will be returned by the billing API.</p>
        <span className="billing-pill">Phase 11</span>
      </section>
      <section className="billing-placeholder">
        <span className="billing-placeholder-label">USAGE SUMMARY</span>
        <strong>No live usage data</strong>
        <p>Execution and token totals will come from organization records.</p>
        <span className="billing-pill">Phase 11</span>
      </section>
      <section className="billing-placeholder billing-test-mode">
        <span className="billing-placeholder-label">PAYMENTS</span>
        <strong>Test mode only</strong>
        <p>Checkout will use Razorpay test mode. No real money will move.</p>
        <span className="billing-pill">Phase 11</span>
      </section>
    </div>
  );
}

export function ModulePage({ module }: { module: ModuleName }) {
  const item = modules[module];
  const Icon = item.icon;
  return (
    <>
      <PageHeader
        eyebrow={item.eyebrow}
        title={item.title}
        description={item.description}
        action={
          <button
            className="button button-secondary"
            disabled
            title={`${item.title} API is planned for ${item.phase}`}
          >
            <PlusIcon />
            {item.action}
          </button>
        }
      />
      {module === 'integrations' ? (
        <IntegrationCatalog />
      ) : module === 'usage' ? (
        <BillingEmpty />
      ) : (
        <EmptyListing item={item} />
      )}
      <section className="module-state-panel">
        <div className="module-state-top">
          <span className="module-state-icon">
            <Icon />
          </span>
          <span className="roadmap-pill">Planned · {item.phase}</span>
        </div>
        <h2>{item.intro}</h2>
        <p className="module-state-description">
          This area is in the product navigation so your team can find it, but the backend contract
          that supplies real {item.title.toLowerCase()} data has not shipped yet. No placeholder
          records are shown.
        </p>
        <div className="module-capabilities">
          {item.bullets.map((bullet) => (
            <div key={bullet}>
              <span className="capability-mark">—</span>
              {bullet}
            </div>
          ))}
        </div>
        <div className="module-state-footer">
          <span>There is no live data to display yet.</span>
          <Link to="/app/dashboard">
            Return to overview <span aria-hidden="true">→</span>
          </Link>
        </div>
      </section>
    </>
  );
}
