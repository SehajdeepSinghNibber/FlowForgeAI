import { createContext, useContext, useMemo, useState } from 'react';
import type { MeResponse } from '@flowforge/shared';
import { useAuth } from './AuthProvider';

interface OrganizationContextValue {
  organization: MeResponse['memberships'][number] | null;
  selectOrganization: (orgId: string) => void;
}

const OrganizationContext = createContext<OrganizationContextValue | null>(null);
const ACTIVE_ORG_KEY = 'flowforge-active-org';

export function OrganizationProvider({ children }: { children: React.ReactNode }) {
  const { me } = useAuth();
  const [activeId, setActiveId] = useState(() => window.sessionStorage.getItem(ACTIVE_ORG_KEY));
  const memberships = me?.memberships ?? [];
  const organization =
    memberships.find((membership) => membership.orgId === activeId) ?? memberships[0] ?? null;

  const value = useMemo<OrganizationContextValue>(
    () => ({
      organization,
      selectOrganization: (orgId) => {
        window.sessionStorage.setItem(ACTIVE_ORG_KEY, orgId);
        setActiveId(orgId);
      },
    }),
    [organization],
  );

  return <OrganizationContext.Provider value={value}>{children}</OrganizationContext.Provider>;
}

export function useOrganization() {
  const value = useContext(OrganizationContext);
  if (!value) throw new Error('useOrganization must be used within OrganizationProvider');
  return value;
}
