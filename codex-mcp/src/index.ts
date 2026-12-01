// Worker entry: routing from app.ts, with the account in one Durable Object.
import { DurableObject } from "cloudflare:workers"
import { AccountCore, type KV, type Turn } from "./account.ts"
import { type AppAccount, makeApp } from "./app.ts"
import type { Env } from "./store.ts"

/**
 * The single place the ChatGPT tokens live and get refreshed. Every request
 * reaches the same instance (idFromName("default")), so refreshes never
 * overlap. A pending device login is polled on the alarm.
 */
export class CodexAccount extends DurableObject<Env> {
  private core: AccountCore
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const kv: KV = {
      get: (k) => ctx.storage.get(k),
      put: (k, v) => ctx.storage.put(k, v),
      delete: (k) => ctx.storage.delete(k),
      setAlarm: (at) => ctx.storage.setAlarm(at),
    }
    this.core = new AccountCore(kv)
  }
  status() { return this.core.status() }
  startLogin() { return this.core.startLogin() }
  logout() { return this.core.logout() }
  importAuth(auth: unknown) { return this.core.importAuth(auth as { tokens?: never }) }
  token(force?: boolean) { return this.core.token(force) }
  getConversation(id: string) { return this.core.getConversation(id) }
  putConversation(id: string, turns: Turn[]) { return this.core.putConversation(id, turns) }
  async alarm() { await this.core.pollLogin() }
}

const app = makeApp((env) => {
  if (!env.ACCOUNT) throw new Error("ACCOUNT Durable Object binding missing (see wrangler.jsonc)")
  return env.ACCOUNT.get(env.ACCOUNT.idFromName("default")) as unknown as AppAccount
})

export default { fetch: (req, env) => app.fetch(req, env) } satisfies ExportedHandler<Env>
