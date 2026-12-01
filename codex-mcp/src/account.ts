// Your ChatGPT/Codex sign-in, the way the Codex CLI does it: device-code
// login at auth.openai.com, then access + refresh tokens. Refresh tokens
// rotate (each refresh returns a new one and retires the old), so exactly one
// place may refresh: this class, run inside a single Durable Object. Two
// overlapping refreshes would log you out ("refresh_token_reused").
//
// Plain class over a small storage interface so tests can run it in Node; the
// Durable Object wrapper is in do.ts.

export const ISSUER = "https://auth.openai.com"
export const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"  // the Codex CLI's (codex-rs/login/src/auth/manager.rs)
const REFRESH_EARLY_MS = 60_000
const LOGIN_TTL_MS = 15 * 60_000
const MAX_TURNS = 40  // messages kept per conversation

export interface KV {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  setAlarm(at: number): Promise<void>
}

export type Tokens = {
  access_token: string
  refresh_token: string
  id_token: string
  account_id?: string
  expires_at: number
  email?: string
  plan?: string
  last_refresh: string
}
type Pending = { device_auth_id: string; user_code: string; interval: number; started_at: number; error?: string }
export type Status = {
  logged_in: boolean
  email?: string
  plan?: string
  account_id?: string
  token_expires_at?: string
  login?: { verification_url: string; user_code: string; expires_at: string } | { error: string }
}
export type Turn = { role: "user" | "assistant"; content: string }

export class AccountError extends Error {}

export class AccountCore {
  private refreshing: Promise<Tokens> | null = null
  private kv: KV
  private fetchFn: typeof fetch
  constructor(kv: KV, fetchFn: typeof fetch = (...a) => fetch(...a)) {
    this.kv = kv
    this.fetchFn = fetchFn
  }

  async status(): Promise<Status> {
    const t = await this.kv.get<Tokens>("tokens")
    const p = await this.kv.get<Pending>("pending")
    const s: Status = { logged_in: !!t }
    if (t) Object.assign(s, { email: t.email, plan: t.plan, account_id: t.account_id, token_expires_at: new Date(t.expires_at).toISOString() })
    if (p) s.login = p.error ? { error: p.error } : { verification_url: `${ISSUER}/codex/device`, user_code: p.user_code, expires_at: new Date(p.started_at + LOGIN_TTL_MS).toISOString() }
    return s
  }

  /** Step 1 of device login: get a code for the user to enter at auth.openai.com/codex/device. Polling runs on the alarm. */
  async startLogin(): Promise<Status> {
    const res = await this.fetchFn(`${ISSUER}/api/accounts/deviceauth/usercode`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: CLIENT_ID }),
    })
    if (!res.ok) throw new AccountError(`device login request failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`)
    const j = (await res.json()) as { device_auth_id: string; user_code?: string; usercode?: string; interval?: string | number }
    const interval = Math.max(2, Number(j.interval) || 5)
    await this.kv.put<Pending>("pending", { device_auth_id: j.device_auth_id, user_code: (j.user_code ?? j.usercode)!, interval, started_at: Date.now() })
    await this.kv.setAlarm(Date.now() + interval * 1000)
    return this.status()
  }

  /** One poll of a pending device login. Returns true when it is finished (either way). */
  async pollLogin(): Promise<boolean> {
    const p = await this.kv.get<Pending>("pending")
    if (!p || p.error) return true
    if (Date.now() - p.started_at > LOGIN_TTL_MS) {
      await this.kv.put<Pending>("pending", { ...p, error: "the login code expired: start again" })
      return true
    }
    const res = await this.fetchFn(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_auth_id: p.device_auth_id, user_code: p.user_code }),
    })
    if (res.status === 403 || res.status === 404) {
      await this.kv.setAlarm(Date.now() + p.interval * 1000)
      return false
    }
    if (!res.ok) {
      await this.kv.put<Pending>("pending", { ...p, error: `login failed: HTTP ${res.status}` })
      return true
    }
    const code = (await res.json()) as { authorization_code: string; code_verifier: string }
    const ex = await this.fetchFn(`${ISSUER}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code.authorization_code,
        redirect_uri: `${ISSUER}/deviceauth/callback`,
        client_id: CLIENT_ID,
        code_verifier: code.code_verifier,
      }),
    })
    if (!ex.ok) {
      await this.kv.put<Pending>("pending", { ...p, error: `token exchange failed: HTTP ${ex.status} ${(await ex.text()).slice(0, 300)}` })
      return true
    }
    await this.save((await ex.json()) as RawTokens)
    await this.kv.delete("pending")
    return true
  }

  /** Bring tokens from a Codex CLI auth.json (use a separate CODEX_HOME: see README). */
  async importAuth(auth: { tokens?: RawTokens }): Promise<Status> {
    const t = auth?.tokens
    if (!t?.access_token || !t.refresh_token || !t.id_token) throw new AccountError("that isn't a Codex auth.json with ChatGPT tokens (auth_mode chatgpt)")
    await this.save(t)
    return this.status()
  }

  async logout(): Promise<Status> {
    await this.kv.delete("tokens")
    await this.kv.delete("pending")
    return this.status()
  }

  /** A valid access token, refreshed first when it is about to expire (or when `force`, after a 401). */
  async token(force = false): Promise<{ access_token: string; account_id?: string }> {
    let t = await this.kv.get<Tokens>("tokens")
    if (!t) throw new AccountError("not signed in: call codex_login (action start) and approve the code")
    if (force || t.expires_at - REFRESH_EARLY_MS < Date.now()) {
      // One refresh at a time; concurrent callers share it.
      this.refreshing ??= this.refresh(t).finally(() => { this.refreshing = null })
      t = await this.refreshing
    }
    return { access_token: t.access_token, account_id: t.account_id }
  }

  private async refresh(t: Tokens): Promise<Tokens> {
    const res = await this.fetchFn(`${ISSUER}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: t.refresh_token }),
    })
    const text = await res.text()
    if (!res.ok) {
      if (/refresh_token_(expired|reused|invalidated)|invalid_grant/.test(text)) {
        await this.kv.delete("tokens")
        throw new AccountError("the sign-in expired or was used elsewhere: call codex_login (action start) again")
      }
      throw new AccountError(`token refresh failed: HTTP ${res.status} ${text.slice(0, 300)}`)
    }
    return this.save({ ...t, ...(JSON.parse(text) as Partial<RawTokens>) } as RawTokens)
  }

  private async save(raw: RawTokens): Promise<Tokens> {
    const idc = jwtClaims(raw.id_token)
    const auth = (idc["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>
    const exp = Number(jwtClaims(raw.access_token).exp)
    const t: Tokens = {
      access_token: raw.access_token,
      refresh_token: raw.refresh_token,
      id_token: raw.id_token,
      account_id: (auth.chatgpt_account_id as string | undefined) ?? raw.account_id,
      expires_at: exp ? exp * 1000 : Date.now() + 3600_000,
      email: idc.email as string | undefined,
      plan: auth.chatgpt_plan_type as string | undefined,
      last_refresh: new Date().toISOString(),
    }
    await this.kv.put("tokens", t)
    return t
  }

  async getConversation(id: string): Promise<Turn[]> {
    return (await this.kv.get<Turn[]>(`conv:${id}`)) ?? []
  }

  async putConversation(id: string, turns: Turn[]): Promise<void> {
    await this.kv.put(`conv:${id}`, turns.slice(-MAX_TURNS))
  }
}

type RawTokens = { access_token: string; refresh_token: string; id_token: string; account_id?: string }

export function jwtClaims(jwt: string): Record<string, unknown> {
  try {
    const part = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")
    return JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)))
  } catch {
    return {}
  }
}
