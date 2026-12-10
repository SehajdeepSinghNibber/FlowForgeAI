import { Link } from 'react-router-dom';
import {
  ArrowRightIcon,
  CheckIcon,
  GitHubLogoIcon,
  LayersIcon,
  LockClosedIcon,
  TokensIcon,
} from '@radix-ui/react-icons';
import { useAuth } from '../auth/AuthProvider';
import { useTheme } from '../components/ThemeProvider';

function Brand() {
  return (
    <span className="brand-lockup marketing-brand">
      <span className="brand-mark">F</span>
      <span className="brand-name">
        FlowForge<span>AI</span>
      </span>
    </span>
  );
}

export function MarketingPage() {
  const { status } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const startPath = status === 'authenticated' ? '/app/dashboard' : '/signup';

  return (
    <div className="marketing-page">
      <header className="marketing-nav">
        <Link to="/" aria-label="FlowForge home">
          <Brand />
        </Link>
        <nav className="marketing-nav-links" aria-label="Main navigation">
          <a href="#platform">Platform</a>
          <a href="#security">Security</a>
          <a href="#how-it-works">How it works</a>
        </nav>
        <div className="marketing-nav-actions">
          <button
            className="icon-button theme-toggle"
            onClick={toggleTheme}
            aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
          >
            <span aria-hidden="true">{theme === 'light' ? '◐' : '☼'}</span>
          </button>
          <Link className="nav-signin" to="/login">
            Sign in
          </Link>
          <Link className="button button-primary nav-cta" to={startPath}>
            Get started <ArrowRightIcon />
          </Link>
        </div>
      </header>

      <main>
        <section className="hero-section">
          <div className="hero-copy">
            <div className="hero-kicker">
              <span className="kicker-line" />
              BUILD AND RUN AI WORKFLOWS
            </div>
            <h1>
              Make your team's
              <br />
              work <em>flow.</em>
            </h1>
            <p className="hero-description">
              Bring reliable automation and AI reasoning together in one workspace. Design a
              workflow, connect the tools you trust, and keep every run observable.
            </p>
            <div className="hero-actions">
              <Link to={startPath} className="button button-primary button-large">
                Start building <ArrowRightIcon />
              </Link>
              <Link to="/login" className="hero-secondary">
                Already have an account <span aria-hidden="true">→</span>
              </Link>
            </div>
            <div className="hero-assurance">
              <CheckIcon /> Team workspaces <span /> Auditable runs <span /> Human approvals
            </div>
          </div>
          <div
            className="hero-visual"
            aria-label="Illustration of a workflow automation"
            role="img"
          >
            <div className="visual-caption">
              <span className="visual-caption-dot" />A workflow, at a glance
            </div>
            <div className="workflow-canvas">
              <div className="canvas-toolbar">
                <span className="canvas-file">
                  <LayersIcon /> Review pipeline
                </span>
                <span className="canvas-status">Draft</span>
              </div>
              <div className="flow-track">
                <div className="flow-node trigger-node">
                  <span className="node-icon node-trigger">
                    <GitHubLogoIcon />
                  </span>
                  <span className="node-label">Trigger</span>
                  <strong>Pull request opened</strong>
                  <small>GitHub event</small>
                </div>
                <span className="flow-connector" aria-hidden="true" />
                <div className="flow-node agent-node">
                  <span className="node-icon node-agent">
                    <TokensIcon />
                  </span>
                  <span className="node-label">AI agent</span>
                  <strong>Review changes</strong>
                  <small>Code review agent</small>
                </div>
                <span className="flow-connector" aria-hidden="true" />
                <div className="flow-node approval-node">
                  <span className="node-icon node-approval">
                    <LockClosedIcon />
                  </span>
                  <span className="node-label">Approval</span>
                  <strong>Team sign-off</strong>
                  <small>Human in the loop</small>
                </div>
              </div>
              <div className="canvas-footer">
                <span>
                  <span className="canvas-check">✓</span> Clear steps, visible outcomes
                </span>
                <span>Example flow</span>
              </div>
            </div>
            <div className="visual-note">
              <span className="visual-note-mark">↳</span>
              <span>
                Start with a clear process.
                <br />
                Add intelligence where it helps.
              </span>
            </div>
          </div>
        </section>

        <section className="platform-section" id="platform">
          <div className="section-intro">
            <p className="eyebrow">ONE PLACE TO AUTOMATE</p>
            <h2>Complex work, made dependable.</h2>
            <p>
              FlowForge gives your team the building blocks to automate multi-step work with control
              and clarity.
            </p>
          </div>
          <div className="platform-grid">
            <article className="platform-feature feature-workflows">
              <div className="feature-icon">
                <LayersIcon />
              </div>
              <p className="feature-label">01 · WORKFLOWS</p>
              <h3>See how work moves.</h3>
              <p>
                Shape triggers, decisions, AI steps, and approvals into a process your team can
                understand.
              </p>
              <span className="feature-detail">Visual, versioned, reviewable</span>
            </article>
            <article className="platform-feature feature-agents">
              <div className="feature-icon feature-icon-dark">
                <TokensIcon />
              </div>
              <p className="feature-label">02 · AGENTS</p>
              <h3>Give AI a clear role.</h3>
              <p>
                Configure focused agents with explicit instructions, tools, and execution limits.
              </p>
              <span className="feature-detail">Scoped tools · Human approval</span>
            </article>
            <article className="platform-feature feature-integrations">
              <div className="feature-icon feature-icon-outline">
                <GitHubLogoIcon />
              </div>
              <p className="feature-label">03 · INTEGRATIONS</p>
              <h3>Connect with confidence.</h3>
              <p>
                Keep connections organization scoped and credentials protected at the service
                boundary.
              </p>
              <span className="feature-detail">Audited · Tenant isolated</span>
            </article>
          </div>
        </section>

        <section className="security-section" id="security">
          <div className="security-copy">
            <p className="eyebrow">BUILT FOR TEAMS</p>
            <h2>Automation you can inspect.</h2>
            <p>
              Every organization gets its own workspace boundary. Roles, invitations, and audit
              records help teams stay in control as automation grows.
            </p>
            <Link to={startPath} className="text-link">
              Explore your workspace <ArrowRightIcon />
            </Link>
          </div>
          <div className="security-points">
            <div>
              <span className="security-check">
                <CheckIcon />
              </span>
              <div>
                <strong>Clear access boundaries</strong>
                <p>Organization membership and roles are enforced by the API.</p>
              </div>
            </div>
            <div>
              <span className="security-check">
                <CheckIcon />
              </span>
              <div>
                <strong>Protected credentials</strong>
                <p>External secrets stay outside agent prompts and browser storage.</p>
              </div>
            </div>
            <div>
              <span className="security-check">
                <CheckIcon />
              </span>
              <div>
                <strong>Reviewable activity</strong>
                <p>Sensitive account and organization actions leave an audit record.</p>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="marketing-footer">
        <Brand />
        <span>Thoughtful automation for the work that matters.</span>
        <div>
          <Link to="/login">Sign in</Link>
          <Link to="/signup">Create account</Link>
        </div>
      </footer>
    </div>
  );
}
