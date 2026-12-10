import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  AuthTokenResponse,
  LoginBody,
  MeResponse,
  RegisterBody,
  UserDto,
} from '@flowforge/shared';
import { API_BASE_PATH } from '@flowforge/shared/api';
import { ApiError, apiFetch } from '../lib/api';

type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

interface AuthContextValue {
  status: AuthStatus;
  me: MeResponse | null;
  user: UserDto | null;
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
  signIn: (body: LoginBody) => Promise<MeResponse>;
  signUp: (body: RegisterBody) => Promise<void>;
  signOut: () => Promise<void>;
  refreshMe: () => Promise<MeResponse>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
let refreshInFlight: Promise<AuthTokenResponse | null> | null = null;

async function refreshSession(): Promise<AuthTokenResponse | null> {
  if (!refreshInFlight) {
    refreshInFlight = apiFetch<AuthTokenResponse>('/auth/refresh', { method: 'POST' })
      .catch(() => null)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

async function fetchMe(token: string) {
  return apiFetch<MeResponse>('/me', { token });
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [me, setMe] = useState<MeResponse | null>(null);
  const tokenRef = useRef<string | null>(null);

  const applySession = useCallback((session: AuthTokenResponse) => {
    tokenRef.current = session.accessToken;
    setMe((current) => (current ? { ...current, user: session.user } : current));
  }, []);

  const refreshMe = useCallback(async () => {
    const token = tokenRef.current;
    if (!token) throw new Error('Your session has ended. Please sign in again.');
    const current = await fetchMe(token);
    setMe(current);
    return current;
  }, []);

  const request = useCallback(
    async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
      const send = (token: string | null) =>
        apiFetch<T>(path, {
          ...options,
          token,
        });

      try {
        return await send(tokenRef.current);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        const session = await refreshSession();
        if (!session) {
          tokenRef.current = null;
          setMe(null);
          setStatus('anonymous');
          throw error;
        }
        applySession(session);
        setStatus('authenticated');
        return send(session.accessToken);
      }
    },
    [applySession],
  );

  const signIn = useCallback(async (body: LoginBody) => {
    const session = await apiFetch<AuthTokenResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    tokenRef.current = session.accessToken;
    const current = await fetchMe(session.accessToken);
    setMe(current);
    setStatus('authenticated');
    return current;
  }, []);

  const signUp = useCallback(async (body: RegisterBody) => {
    await apiFetch<{ status: 'verification_sent' }>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }, []);

  const signOut = useCallback(async () => {
    try {
      await apiFetch<void>('/auth/logout', { method: 'POST' });
    } finally {
      window.sessionStorage.removeItem('flowforge-active-org');
      tokenRef.current = null;
      setMe(null);
      setStatus('anonymous');
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    void refreshSession().then(async (session) => {
      if (!mounted) return;
      if (!session) {
        setStatus('anonymous');
        return;
      }
      tokenRef.current = session.accessToken;
      try {
        const current = await fetchMe(session.accessToken);
        if (mounted) {
          setMe(current);
          setStatus('authenticated');
        }
      } catch {
        if (mounted) {
          tokenRef.current = null;
          setMe(null);
          setStatus('anonymous');
        }
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ status, me, user: me?.user ?? null, request, signIn, signUp, signOut, refreshMe }),
    [status, me, request, signIn, signUp, signOut, refreshMe],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used within AuthProvider');
  return value;
}

export function oauthStartUrl(provider: 'google' | 'github', returnTo = '/organizations') {
  const query = new URLSearchParams({ returnTo });
  return `${API_BASE_PATH}/auth/oauth/${provider}/start?${query.toString()}`;
}
