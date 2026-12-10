import { useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  ActivityLogIcon,
  BarChartIcon,
  ExitIcon,
  GearIcon,
  GitHubLogoIcon,
  HomeIcon,
  LayersIcon,
  MoonIcon,
  PersonIcon,
  SunIcon,
  TokensIcon,
} from '@radix-ui/react-icons';
import { useAuth } from '../auth/AuthProvider';
import { useOrganization } from '../auth/OrganizationProvider';
import { useTheme } from './ThemeProvider';

const primaryNav = [
  { to: '/app/dashboard', label: 'Overview', icon: HomeIcon },
  { to: '/app/workflows', label: 'Workflows', icon: LayersIcon },
  { to: '/app/agents', label: 'Agents', icon: TokensIcon },
  { to: '/app/integrations', label: 'Integrations', icon: GitHubLogoIcon },
  { to: '/app/executions', label: 'Executions', icon: ActivityLogIcon },
  { to: '/app/usage', label: 'Usage & billing', icon: BarChartIcon },
];

export function AppShell() {
  const { me, user, signOut } = useAuth();
  const { organization, selectOrganization } = useOrganization();
  const { theme, toggleTheme } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const navigate = useNavigate();

  const closeMenu = () => setMenuOpen(false);
  const handleSignOut = async () => {
    await signOut();
    navigate('/login', { replace: true });
  };

  return (
    <div className="app-frame">
      {menuOpen && (
        <button className="mobile-scrim" onClick={closeMenu} aria-label="Close navigation" />
      )}
      <aside className={`app-sidebar${menuOpen ? ' sidebar-open' : ''}`}>
        <NavLink to="/app/dashboard" className="brand-lockup" onClick={closeMenu}>
          <span className="brand-mark">F</span>
          <span className="brand-name">
            FlowForge<span>AI</span>
          </span>
        </NavLink>

        <div className="sidebar-org-label">WORKSPACE</div>
        {organization ? (
          <label className="org-select-wrap">
            <span className="org-avatar">{organization.orgName.slice(0, 1).toUpperCase()}</span>
            <select
              aria-label="Select organization"
              value={organization.orgId}
              onChange={(event) => selectOrganization(event.target.value)}
            >
              {(me?.memberships ?? []).map((item) => (
                <option value={item.orgId} key={item.orgId}>
                  {item.orgName}
                </option>
              ))}
            </select>
            <span className="org-role">{organization.role}</span>
          </label>
        ) : (
          <button
            className="org-create-link"
            onClick={() => {
              closeMenu();
              navigate('/organizations');
            }}
          >
            Choose an organization <span aria-hidden="true">↗</span>
          </button>
        )}

        <nav className="sidebar-nav" aria-label="Main navigation">
          <span className="sidebar-section-label">BUILD</span>
          {primaryNav.slice(0, 4).map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              onClick={closeMenu}
              className={({ isActive }) => `nav-item${isActive ? ' nav-active' : ''}`}
            >
              <Icon aria-hidden="true" /> <span>{label}</span>
            </NavLink>
          ))}
          <span className="sidebar-section-label sidebar-section-spaced">OPERATE</span>
          {primaryNav.slice(4).map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              onClick={closeMenu}
              className={({ isActive }) => `nav-item${isActive ? ' nav-active' : ''}`}
            >
              <Icon aria-hidden="true" /> <span>{label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <NavLink
            to="/app/settings"
            onClick={closeMenu}
            className={({ isActive }) => `nav-item${isActive ? ' nav-active' : ''}`}
          >
            <GearIcon aria-hidden="true" />
            <span>Organization settings</span>
          </NavLink>
          <NavLink
            to="/app/profile"
            onClick={closeMenu}
            className={({ isActive }) => `nav-item${isActive ? ' nav-active' : ''}`}
          >
            <PersonIcon aria-hidden="true" />
            <span>Profile</span>
          </NavLink>
          <div className="sidebar-user">
            <span className="user-avatar">{user?.name.slice(0, 1).toUpperCase() ?? 'U'}</span>
            <div className="user-meta">
              <strong>{user?.name}</strong>
              <span>{user?.email}</span>
            </div>
            <button
              className="icon-button user-exit"
              onClick={() => void handleSignOut()}
              aria-label="Sign out"
              title="Sign out"
            >
              <ExitIcon />
            </button>
          </div>
        </div>
      </aside>

      <div className="app-main-column">
        <header className="app-topbar">
          <button
            className="icon-button mobile-menu-button"
            onClick={() => setMenuOpen(true)}
            aria-label="Open navigation"
          >
            <span className="menu-glyph" aria-hidden="true">
              ☰
            </span>
          </button>
          <div className="topbar-context">
            <span className="context-dot" />
            <span>{organization?.orgName ?? 'Personal workspace'}</span>
          </div>
          <div className="topbar-actions">
            <span className="topbar-role">{organization?.role ?? 'Member'}</span>
            <button
              className="icon-button theme-toggle"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'light' ? 'dark' : 'light'} theme`}
              title="Toggle theme"
            >
              {theme === 'light' ? <MoonIcon /> : <SunIcon />}
            </button>
            <button
              className="topbar-avatar"
              onClick={() => navigate('/app/profile')}
              aria-label="Open profile"
            >
              {user?.name.slice(0, 1).toUpperCase() ?? 'U'}
            </button>
          </div>
        </header>
        <main className="app-content">
          <Outlet />
        </main>
        <footer className="app-footer">
          <span>FlowForge AI</span>
          <span>Workflow automation for teams</span>
        </footer>
      </div>
    </div>
  );
}
